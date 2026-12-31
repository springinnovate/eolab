import test from "node:test";
import assert from "node:assert/strict";
import { ModelsView } from "../../src/models/view.js";
import { describeModelProgress } from "../../src/processing/presentation.js";
import { captureModelSubmission, createModelDraft, modelSourceKey } from "../../src/models/inputs.js";
import { SUMMARY_MARKUP, SummaryControlDocument } from "../../test-support/processing/summary-document.js";
import { model, raster, area, selection, invocation, job, clipModel, clipResult, statisticsResult, seriesModel, timeSeriesResult, fileManifest } from "../../test-support/models/fixtures.js";

/** Render the actual Models view over current application markup.
 * @return {Object} View, document, mutable state and action log.
 */
function fixture() {
    const doc = new SummaryControlDocument(); const actions = [];
    const view = new ModelsView(doc);
    const callbacks = Object.fromEntries(["Open", "Close", "Page", "Query", "Choose", "Edit", "Input", "Area", "Vector", "EditFilter", "Submit", "Retry", "RefreshRuns", "ClearRuns", "ConfirmClearRuns", "KeepRuns", "More", "Run", "Cancel", "Duplicate", "Yaml", "ShowOutput", "Renew", "Rename", "Delete", "ConfirmDelete", "KeepRun", "UndoDelete", "DismissDelete", "TemporalDataset", "TemporalVariable", "TemporalMonth", "UseTemporalMonth", "RetryTemporalDataset", "TemporalEdit"]
        .map(name => [`on${name}`, (...values) => actions.push([name, ...values])]));
    view.bind(callbacks);
    const state = {active: true, page: "setup", library: [model], query: "", draft: createModelDraft(model, {rasters: [raster], area}, "draft-1"),
        runs: [], selectedRun: null, pending: null, error: "", yaml: null};
    view.render(state); return {doc, view, state, actions};
}

test("run detail distinguishes queue wait, elapsed calculation and time to all results", () => {
    const h = fixture(), start = new Date(Date.now() - 3200).toISOString();
    const saved = job({createdAt: start, completionEstimate: {lowerSeconds: 18, upperSeconds: 34}});
    Object.assign(h.state, {page: "run", selectedRun: saved.jobId, runs: [saved]});
    h.view.render(h.state);
    assert.match(h.view.run.estimate.textContent, /In queue \d+ sec\. About 18–34 seconds after the run starts/);
    saved.status = "running";
    saved.progress = {phase: "preparing_rasters", completed: 8, total: 8, stages: [{startedAt: start}]};
    h.view.render(h.state);
    assert.match(h.view.run.estimate.textContent, /Elapsed \d+ sec\. About 18–34 seconds left/);
    h.view.run = null;
    h.view.render(h.state);
    assert.match(h.view.run.estimate.textContent, /18–34 seconds/);
    for (const status of ["queued", "running"]) {
        saved.status = status;
        const suffix = status === "queued" ? " after the run starts." : " left.";
        for (const [upperSeconds, maximum] of [[59, "59 seconds"], [60, "1 minute"], [61, "2 minutes"],
            [3599, "60 minutes"], [3600, "1 hour"], [3601, "2 hours"]]) {
            saved.completionEstimate = {lowerSeconds: 0, upperSeconds};
            h.view.run = null;
            h.view.render(h.state);
            assert.ok(h.view.run.estimate.textContent.endsWith(`Within ${maximum}${suffix}`),
                h.view.run.estimate.textContent);
        }
    }
    saved.completionEstimate = {lowerSeconds: null, upperSeconds: null}; h.view.render(h.state);
    assert.match(h.view.run.estimate.textContent, /Elapsed \d+ sec\./);
    saved.completionEstimate = null; h.view.render(h.state);
    assert.match(h.view.run.estimate.textContent, /^Elapsed \d+ sec\.$/);
    for (const status of ["cancelling", "failed", "cancelled", "ready"]) {
        saved.status = status; h.view.render(h.state); assert.equal(h.view.run.estimate.hidden, true);
    }
});

test("checkbox model parameters submit independent boolean values", () => {
    const h = fixture();
    const recipe = {...model, inputs: {raster: {type: "raster", label: "Elevation raster (DEM)"}},
        parameters: {upstream: {type: "boolean", label: "Upstream", default: true},
            downstream: {type: "boolean", label: "Downstream", default: true}}};
    h.state.draft = createModelDraft(recipe, {rasters: [raster]}, "flow-directions");
    h.view.render(h.state);
    const {upstream, downstream} = h.view.setup.parameters;
    assert.equal(upstream.type, "checkbox");
    assert.equal(downstream.type, "checkbox");
    assert.equal(upstream.parentNode.htmlFor, upstream.id);
    assert.equal(upstream.parentNode.textContent, "Upstream");
    assert.equal(upstream.checked, true);
    assert.equal(downstream.checked, true);

    downstream.checked = false;
    downstream.dispatchEvent(new Event("change"));
    const [action, edit] = h.actions.at(-1);
    assert.equal(action, "Edit");
    Object.assign(h.state.draft, edit);
    h.view.render(h.state);
    assert.equal(downstream.checked, false);
    assert.deepEqual(captureModelSubmission(h.state.draft, "f".repeat(32), 0).parameters,
        {upstream: true, downstream: false});
});

test("an unfinished distance cannot turn into an unlimited calculation when another field changes", () => {
    const h = fixture();
    const recipe = {...model, parameters: {cutoff_m: {type: "optional_number", label: "Maximum distance",
        unit: "m", exclusiveMinimum: 0, default: null}}};
    const draft = createModelDraft(recipe, {rasters: [raster], area}, "distance");
    h.state.draft = draft;
    h.view.render(h.state);
    const distance = h.view.setup.parameters.cutoff_m;
    // With "1e" still visible, a number input exposes an empty value. Assigning even "" erases the edit.
    distance.validity = {badInput: true};
    Object.defineProperty(distance, "value", {configurable: true, get: () => "", set: () => { distance.validity.badInput = false; }});
    distance.focus();
    distance.dispatchEvent(new Event("input"));
    Object.assign(draft, h.actions.at(-1)[1]);
    h.view.setup.label.focus();
    draft.label = "River survey";
    h.view.render(h.state);
    assert.equal(distance.validity.badInput, true, "editing the run name must retain the unfinished distance");
    assert.throws(() => captureModelSubmission(draft, "f".repeat(32)), /Enter a number for Maximum distance/);

    delete distance.value;
    distance.validity.badInput = false;
    for (const [text, expected] of [["1e3", 1000], ["", null]]) {
        distance.value = text;
        distance.dispatchEvent(new Event("input"));
        Object.assign(draft, h.actions.at(-1)[1]);
        assert.equal(captureModelSubmission(draft, "f".repeat(32)).parameters.cutoff_m, expected);
    }
});

test("setup and saved runs share a collapsed recipe disclosure with their existing YAML actions", () => {
    const h = fixture();
    for (const [index, recipe] of [model, clipModel].entries()) {
        Object.assign(h.state, {page: "setup", draft: createModelDraft(recipe, {rasters: [raster], area}, `recipe-${index}`)});
        h.view.render(h.state);
        const setup = h.view.setup.details;
        assert.equal(setup.root.children[0].textContent, "Tool definition (YAML)");
        assert.equal(Boolean(setup.root.open), false);
        assert.equal(setup.preview.textContent, "View definition");
        assert.equal(setup.model.textContent, "Download definition");
        assert.equal(setup.model.href, `/api/processing/models/${recipe.id}/versions/${recipe.version}/yaml`);
        assert.equal(setup.run.hidden, true);
        assert.equal(h.view.setup.fields.querySelectorAll("p").some(node => node.textContent.includes("uses the choices shown here")), false);
        setup.preview.dispatchEvent(new Event("click")); assert.equal(h.actions.at(-1)[0], "Yaml");
        setup.root.open = true; h.state.draft.label = "Unfinished setup"; h.view.render(h.state);
        assert.equal(h.view.setup.details, setup); assert.equal(setup.root.open, true);

        const saved = job({jobId: String(index + 1).repeat(32), model: recipe, status: "running"});
        Object.assign(h.state, {page: "run", selectedRun: saved.jobId, runs: [saved],
            invocation: {...invocation, model: {...recipe, definition: recipe}, parameters: recipe === model ? invocation.parameters : {}}});
        h.view.render(h.state);
        const run = h.view.run.details;
        assert.equal(run.root.children[0].textContent, setup.root.children[0].textContent);
        assert.equal(Boolean(run.root.open), false);
        assert.equal(run.model.hidden, false); assert.equal(run.run.hidden, false);
        assert.equal(run.model.href, `/api/processing/jobs/${saved.jobId}/model-yaml`);
        assert.equal(run.run.href, `/api/processing/jobs/${saved.jobId}/run-yaml`);
        assert.equal(run.run.textContent, "Download run record");
        run.preview.dispatchEvent(new Event("click")); assert.equal(h.actions.at(-1)[0], "Yaml");
        run.root.open = true; saved.progress.completed = 2; h.view.render(h.state);
        assert.equal(h.view.run.details, run); assert.equal(run.root.open, true);
        assert.equal(h.view.run.cancel.hidden, false);
    }
});

test("separate Undo offers retain full names, action identity and the other notice's focus", () => {
    const h = fixture(), first = {jobId: "1".repeat(32), deletionId: "d".repeat(32),
        label: "Downstream beneficiaries for the full watershed and coastal communities · 2026_10_08_00_00_00"};
    const second = {jobId: "2".repeat(32), deletionId: "e".repeat(32), label: "Cuba population · 2026_10_08_00_00_01"};
    const expiresAt = new Date(Date.now() + 1200).toISOString();
    first.expiresAt = second.expiresAt = expiresAt;
    h.state.deletions = [first, second]; h.view.render(h.state);
    const firstNotice = h.view.deletionNotices.get(first.deletionId), secondNotice = h.view.deletionNotices.get(second.deletionId);
    assert.equal(h.view.elements.deletions.children.length, 2);
    for (const [deletion, notice] of [[first, firstNotice], [second, secondNotice]]) {
        assert.ok(notice.root.children[0].textContent.includes(deletion.label));
        assert.equal(notice.root.children[0].getAttribute("role"), "status");
        assert.equal(notice.undo.getAttribute("aria-label"), `Undo deletion of ${deletion.label}`);
        assert.ok(notice.message.textContent.includes(new Date(expiresAt).toLocaleTimeString()));
        assert.equal(notice.dismiss.textContent, "Delete permanently");
        assert.equal(notice.dismiss.getAttribute("aria-label"), `Delete permanently: ${deletion.label}`);
    }
    secondNotice.undo.focus(); h.view.render(h.state);
    assert.equal(h.view.deletionNotices.get(second.deletionId).undo, secondNotice.undo);
    assert.equal(h.doc.activeElement, secondNotice.undo);
    firstNotice.dismiss.dispatchEvent(new Event("click")); secondNotice.undo.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.slice(-2), [["DismissDelete", first.jobId], ["UndoDelete", second.jobId]]);
    h.state.deletions = [second]; h.view.render(h.state);
    assert.equal(h.view.deletionNotices.has(first.deletionId), false);
    assert.equal(h.doc.activeElement, secondNotice.undo);
    h.state.deletions = []; h.view.render(h.state);
    assert.equal(h.view.elements.deletions.children.length, 0); assert.equal(h.doc.activeElement, h.view.elements["setup-heading"]);
});

test("Undo busy and failed-retry states preserve the named notice and its controls", () => {
    const h = fixture(), deletion = {jobId: "1".repeat(32), deletionId: "d".repeat(32), label: "Cuba population"};
    h.state.deletions = [deletion]; h.view.render(h.state);
    const notice = h.view.deletionNotices.get(deletion.deletionId);
    notice.undo.focus(); deletion.busy = true; h.view.render(h.state);
    assert.equal(notice.undo.disabled, true); assert.equal(notice.dismiss.disabled, true);
    assert.equal(notice.root.getAttribute("aria-busy"), "true");
    assert.ok(notice.root.children[0].textContent.includes(deletion.label));
    assert.match(notice.root.children[0].textContent, /Updating…/);
    deletion.busy = false; h.state.error = "Could not undo deletion: Offline"; h.view.render(h.state);
    assert.equal(h.view.deletionNotices.get(deletion.deletionId), notice);
    assert.equal(notice.undo.disabled, false); assert.equal(notice.dismiss.disabled, false);
    assert.notEqual(notice.root.getAttribute("aria-busy"), "true");
    assert.equal(h.doc.activeElement, notice.undo);
    assert.equal(h.view.elements.error.hidden, false);
    assert.equal(h.view.elements.error.textContent, h.state.error);
    notice.undo.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.at(-1), ["UndoDelete", deletion.jobId]);
});

test("raster choices separate map layers from completed runs and explain unavailable results", () => {
    const h = fixture();
    const result = {kind: "runArtifact", jobId: "1".repeat(32), artifactId: "a".repeat(32), label: "Cuba clip · Clipped raster", expiresAt: "2099-01-01T00:00:00Z"};
    h.state.draft = createModelDraft(model, {rasters: [raster, result], area}, "private-draft");
    h.state.draft.inputs.raster.raster = result; h.state.nextCursor = "older";
    h.view.render(h.state);
    assert.deepEqual(h.view.setup.inputs.raster.source.children.slice(1).map(group => group.label), ["Map layers", "Completed runs"]);
    assert.equal(h.view.setup.inputs.raster.reason.hidden, true);
    assert.equal(h.view.setup.inputs.raster.reason.textContent, "");
    assert.equal(h.view.setup.run.disabled, false);
    assert.equal(h.view.setup.form.querySelectorAll("button").some(button =>
        ["Refresh results", "Load older results"].includes(button.textContent)), false);
    h.state.draft.inputs.raster.raster.available = false; h.state.draft.sources[1].available = false; h.view.render(h.state);
    assert.equal(h.view.setup.run.disabled, true);
    assert.match(h.view.setup.inputs.raster.source.children[2].children[0].textContent, /unavailable/);
    assert.equal(h.view.setup.inputs.raster.source.children[2].children[0].disabled, true);
    assert.equal(h.view.setup.inputs.raster.reason.hidden, false);
    assert.match(h.view.setup.inputs.raster.reason.textContent, /no longer available/);
    h.state.draft.inputs.raster.raster = null; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.raster.reason.textContent, "");
    assert.equal(h.view.setup.inputs.raster.reason.hidden, true);
});

test("run history keeps its order and focused button when other runs appear or disappear", () => {
    const h = fixture(), first = job(), second = job({jobId: "2".repeat(32), label: "Another run"});
    const older = job({jobId: "0".repeat(32), name: "Earlier survey"});
    const newer = job({jobId: "3".repeat(32), name: "Latest survey"});
    Object.assign(h.state, {page: "runs", runs: [first, second]}); h.view.render(h.state);
    const retained = h.view.runCards.get(second.jobId).button;
    retained.focus();
    for (const runs of [[first, second, older], [newer, first, second, older], [newer, second, older], [second]]) {
        h.state.runs = runs;
        h.view.render(h.state);
        const buttons = h.view.elements["runs-list"].querySelectorAll("button");
        assert.deepEqual(buttons.map(button => button.textContent), runs.map(run => run.name));
        assert.equal(h.doc.activeElement?.textContent, second.name);
    }
    assert.equal(h.view.runCards.has(first.jobId), false);
    assert.equal(h.view.elements["runs-list"].children.length, 1);
    assert.equal(h.view.runCards.get(second.jobId).button, retained);
    h.doc.activeElement.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.at(-1), ["Run", second.jobId]);
    h.state.runs = []; h.view.render(h.state);
    assert.equal(h.view.elements["runs-list"].children.length, 0);
    assert.match(h.view.elements["runs-status"].textContent, /No runs in this browser/);
});

test("tool rows and run cards retain native buttons and focus without rewriting hidden cards during search", t => {
    const h = fixture(), run = job();
    let descriptionReads = 0;
    h.state.library = [{...model, get description() { descriptionReads++; return model.description; }}];
    Object.assign(h.state, {page: "runs", runs: [run]}); h.view.render(h.state);
    const runCard = h.view.runCards.get(run.jobId);
    assert.equal(runCard.button.type, "button");
    runCard.button.dispatchEvent(new Event("click"));

    h.state.page = "library"; h.view.render(h.state);
    assert.doesNotMatch(SUMMARY_MARKUP, /<button\b[^>]*>\s*Refresh library\s*<\/button>/i);
    const libraryButton = h.view.elements["library-items"].querySelector("button");
    descriptionReads = 0;
    libraryButton.focus(); h.view.render(h.state);
    assert.equal(descriptionReads, 0, "an unrelated render must not rescan the installed recipes");
    assert.equal(h.view.elements["library-items"].querySelector("button"), libraryButton);
    assert.equal(h.doc.activeElement, libraryButton);
    const cardAttributes = t.mock.method(runCard.button, "setAttribute");
    // The fixture uses plain properties for text and title. Catch even writes of the same value.
    for (const [node, field] of [[runCard.button, "textContent"], [runCard.button, "title"], [runCard.status, "textContent"]]) {
        Object.defineProperty(node, field, {writable: false});
    }
    h.view.elements.query.focus();
    h.state.query = model.title.slice(0, 4); h.view.render(h.state);
    assert.equal(cardAttributes.mock.callCount(), 0, "search must leave the hidden run button untouched");
    assert.equal(h.doc.activeElement, h.view.elements.query);
    assert.equal(libraryButton.type, "button");
    assert.equal(libraryButton.getAttribute("aria-label"), model.title);
    libraryButton.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions, [["Run", run.jobId], ["Choose", model]]);
});

test("Data tools counts and finds Planning and only marks resumable setups as open", () => {
    const doc = new SummaryControlDocument();
    const section = doc.createElement("details");
    const view = new ModelsView(doc, {libraryEntry: {section, name: "Planning", keywords: "planning land use parcels"}});
    const library = [model];
    view.renderLibraryItems([
        {...model, id: "habitat-condition"},
        {...model, id: "polygon-flow-area"},
        {...model, id: "temporal-period-map"},
        {...model, version: "1.1.0"},
    ], "");
    assert.deepEqual(view.elements["library-items"].querySelectorAll("summary").map(node => node.textContent),
        ["Raster & polygon calculations", "Time series", "Water", "Ecosystems"]);
    assert.deepEqual(view.elements["library-items"].children.map(topic => topic.open), [true, true, true, true]);
    view.renderLibraryItems(library, "PARCEL");
    assert.deepEqual(view.findToolNames(library, "PARCEL"), ["Planning"]);
    assert.equal(section.hidden, false);
    assert.equal(view.elements["library-count"].textContent, "1 of 2 tools");
    view.renderLibraryItems(library, "", model);
    const items = view.elements["library-items"];
    assert.equal(view.elements["library-count"].textContent, "2 tools");
    assert.match(items.querySelector("button").getAttribute("aria-describedby"), /-open /);
    view.renderLibraryItems(library, "", null, true);
    assert.equal(section.hidden, true);
    assert.equal(view.elements["library-count"].textContent, "1 tool");
    assert.doesNotMatch(items.querySelector("button").getAttribute("aria-describedby"), /-open /);
    view.renderLibraryItems(library, "parcel", null, true);
    assert.equal(section.hidden, true);
    assert.equal(view.elements["library-count"].textContent, "0 of 1 tool");
});

test("the period map leads Time series without changing discovery order or selecting a tool", () => {
    const h = fixture();
    const period = {...model, id: "temporal-period-map", title: "Create a raster from a time series"};
    const library = [model, clipModel, period, seriesModel];
    Object.assign(h.state, {page: "library", library});
    h.view.render(h.state);
    /** @return {string[]} Tool titles in their displayed order. */
    const titles = () => h.view.elements["library-items"].querySelectorAll("strong").map(label => label.textContent);
    const periodName = "Map a statistic for a period";
    assert.deepEqual(titles(), [periodName, model.title, clipModel.title, seriesModel.title]);
    assert.deepEqual(h.state.library, library);
    assert.deepEqual(library.map(item => item.id), [model.id, clipModel.id, period.id, seriesModel.id]);
    assert.equal(h.actions.length, 0);
    h.state.query = "SCALAR"; h.view.render(h.state);
    assert.deepEqual(titles(), [periodName, model.title, seriesModel.title]);
    h.state.query = clipModel.title; h.view.render(h.state);
    assert.deepEqual(titles(), [clipModel.title]);
    h.state.query = "no matching tool"; h.view.render(h.state);
    assert.deepEqual(titles(), []);
    assert.equal(h.view.elements["library-status"].textContent, "No matching tools.");
    h.state.query = ""; h.view.render(h.state);
    const choose = h.view.elements["library-items"].querySelector("button");
    assert.equal(choose.getAttribute("aria-label"), periodName);
    assert.equal(choose.getAttribute("aria-describedby"), choose.querySelector("small").id);
    choose.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions, [["Choose", period]]);
});

test("SDR opens from Water and explains what the deposition map measures", () => {
    const h = fixture();
    const sdr = {...model, id: "invest-sdr", title: "Map erosion and sediment delivery with InVEST SDR"};
    Object.assign(h.state, {page: "library", library: [sdr], query: "deposition"});
    h.view.render(h.state);
    const library = h.view.elements["library-items"];
    assert.equal(library.querySelector("summary")?.textContent, "Water");
    const button = library.querySelector("button");
    assert.equal(button.getAttribute("aria-label"), "Sediment delivery (InVEST SDR)");
    button.click();
    assert.deepEqual(h.actions.at(-1), ["Choose", sdr]);
});

test("watershed and forest searches lead with the relevant calculations before incidental examples", () => {
    const h = fixture();
    const flow = {...model, id: "polygon-flow-area", title: "Upstream and downstream area"};
    const forest = {...model, id: "storm-runoff", version: "2.0.0", title: "Compare storm runoff with a forest scenario"};
    const example = {...model, version: "1.1.0", description: "Average elevation within a watershed."};
    Object.assign(h.state, {page: "library", library: [example, forest, flow], query: "watershed"});
    h.view.render(h.state);
    const library = h.view.elements["library-items"];
    const choices = library.querySelectorAll("button");
    assert.equal(choices.length, 2);
    choices[0].click();
    assert.deepEqual(h.actions.at(-1), ["Choose", flow]);
    choices[1].click();
    assert.deepEqual(h.actions.at(-1), ["Choose", example]);
    for (const query of ["watersheds", "flow direction"]) {
        h.state.query = query;
        h.view.render(h.state);
        assert.deepEqual(library.querySelectorAll("strong").map(node => node.textContent), ["Trace water flow"]);
    }
    h.state.query = "Water";
    h.view.render(h.state);
    assert.deepEqual(library.querySelectorAll("strong").map(node => node.textContent),
        ["Trace water flow", "Runoff with more forest", "One statistic for the whole area"]);
    h.state.query = "  FoReSt ";
    h.view.render(h.state);
    assert.equal(library.querySelectorAll("button").length, 1);
    library.querySelector("button").click();
    assert.deepEqual(h.actions.at(-1), ["Choose", forest]);
    h.view.elements.query.value = h.state.query = "no matches";
    h.view.render(h.state);
    const reset = h.view.elements["show-all-tools"];
    assert.equal(reset.hidden, false);
    reset.click();
    assert.deepEqual(h.actions.at(-1), ["Query", ""]);
    assert.equal(h.view.elements.query.value, "");
    assert.equal(h.doc.activeElement, h.view.elements.query);
    h.state.library = [];
    h.view.render(h.state);
    assert.equal(reset.hidden, true);
});

test("a combined area and separate polygons have distinct examples and respect the offered library", () => {
    const h = fixture();
    const combined = {...model, version: "1.1.0"};
    const separate = {...model, id: "polygon-raster-statistics", title: "Statistics for each polygon"};
    Object.assign(h.state, {page: "library", library: [separate, combined],
        draft: createModelDraft(combined, {rasters: [raster], area}, "combined")});
    h.view.render(h.state);
    const items = h.view.elements["library-items"], topic = items.querySelector("details");
    assert.equal(h.view.elements["library-count"].textContent, "2 tools");
    assert.deepEqual(items.querySelectorAll("summary").map(node => node.textContent), ["Raster & polygon calculations"]);
    const choices = items.querySelectorAll("button");
    assert.deepEqual(choices.map(node => node.querySelector("strong").textContent),
        ["One statistic for the whole area", "Statistics for each polygon"]);
    assert.deepEqual(choices.map(node => node.querySelector("use").getAttribute("href").split("#")[1]),
        [combined.id, separate.id]);
    assert.equal(choices[1].querySelector("small").textContent, "CSV with one row per polygon");
    const shortcut = SUMMARY_MARKUP.split('id="feature-polygon-means"')[1].split("</button>")[0];
    assert.equal(shortcut.match(/<strong>([^<]+)<\/strong>/)[1], choices[1].querySelector("strong").textContent);
    assert.match(shortcut, /<small>Summarize a raster in one CSV row per selected polygon\.<\/small>/);
    topic.open = false; topic.dispatchEvent(new Event("toggle"));
    h.state.query = "polygon"; h.view.render(h.state);
    assert.equal(items.querySelector("details").open, true);
    h.state.query = ""; h.view.render(h.state);
    assert.equal(items.querySelector("details").open, false);

    h.state.page = "setup"; h.view.render(h.state);
    const {fields, label} = h.view.setup;
    const [guide, description, comparison] = fields.querySelectorAll("details");
    assert.equal(guide.querySelector("summary").textContent, "Tool guide");
    assert.equal(Boolean(guide.open), false);
    assert.match(fields.querySelector("p").textContent, /[Cc]ombine.*polygons.*one value/);
    assert.equal(h.view.elements["setup-heading"].querySelector("use").getAttribute("href"),
        choices[0].querySelector("use").getAttribute("href"));
    guide.open = true;
    assert.equal(description.querySelector("p").textContent, combined.description);
    assert.match(fields.querySelector("figcaption").textContent, /12, 18 and 12.*42/);
    assert.equal(comparison.hidden, false);
    label.focus();
    comparison.open = true;
    h.state.library = [combined]; h.view.render(h.state);
    assert.equal(comparison.hidden, true);
    assert.equal(guide.open, true);
    assert.equal(h.doc.activeElement, label);
    assert.equal(h.view.setup.fields, fields);
    assert.equal(h.view.elements["library-count"].hidden, true);
    assert.equal(h.actions.length, 0);
});

test("tool rows describe their task and the description remains searchable and visible in setup", () => {
    const h = fixture();
    h.state.page = "runs"; h.view.render(h.state);
    h.doc.querySelector("#open-models").dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.map(([action, page]) => action === "Page" ? page : action), ["library", "Open"]);
    const recipe = {...model, description: "Valid pixels have equal weight; missing values are excluded.",
        outputFiles: {summary_result: {...model.outputFiles.statistics, label: "Summary statistic"},
            masked_values: model.outputFiles.statistics, "valid-pixel_count": model.outputFiles.statistics},
        outputs: {summary_result: {...model.outputs.statistics, label: "Summary statistic"},
            masked_values: {...model.outputs.statistics},
            "valid-pixel_count": {...model.outputs.statistics, label: null}}};
    Object.assign(h.state, {page: "library", library: [recipe], query: "EQUAL WEIGHT",
        draft: createModelDraft(recipe, {rasters: [raster], area}, "compact-card")});
    h.view.render(h.state);
    const choices = h.view.elements["library-items"].querySelectorAll("button");
    assert.equal(choices.length, 1);
    assert.deepEqual(choices[0].children[0].children.map(node => node.textContent), [recipe.title, recipe.description]);
    choices[0].dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.at(-1), ["Choose", recipe]);

    h.state.page = "setup"; h.view.render(h.state);
    assert.equal(h.view.elements.setup.hidden, false);
    assert.equal(h.view.setup.fields.children[0].textContent, recipe.description);
    assert.equal(h.view.elements["setup-heading"].querySelector("svg"), null, "another version has no borrowed artwork");
});

test("run renewal and deletion have explicit scope, confirmation and busy feedback", () => {
    const h = fixture(), artifacts = fileManifest();
    const ready = job({name: "Downstream beneficiaries for the full watershed and coastal communities",
        status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    Object.assign(h.state, {page: "run", runs: [ready], selectedRun: ready.jobId});
    h.view.render(h.state);
    assert.equal(h.view.run.renew.hidden, false);
    assert.equal(h.view.run.remove.hidden, false);
    assert.equal(h.view.run.confirmation.hidden, true);
    assert.equal(h.view.run.remove.parentNode, h.view.run.confirmation.parentNode);
    assert.ok(h.view.run.remove.className.split(" ").includes("models-action-danger"));
    assert.ok(h.view.run.confirm.className.split(" ").includes("models-action-danger"));
    assert.equal(h.view.run.keep.className.split(" ").includes("models-action-danger"), false);
    assert.equal(h.view.run.confirmation.getAttribute("role"), "group");
    assert.equal(h.view.run.confirmation.getAttribute("aria-describedby"), h.view.run.warning.id);
    assert.ok(h.view.run.warning.id);
    assert.equal(h.view.run.keep.textContent, "Keep run");
    assert.equal(h.view.run.confirm.textContent, "Delete run and results");
    h.view.run.remove.dispatchEvent(new Event("click")); assert.equal(h.actions.at(-1)[0], "Delete");
    h.state.deleteConfirmation = ready.jobId; h.view.render(h.state);
    assert.ok(h.view.run.warning.textContent.includes(ready.label));
    assert.match(h.view.run.warning.textContent, /all its result files/);
    assert.match(h.view.run.warning.textContent, /removed from the map/);
    assert.match(h.view.run.warning.textContent, /undo this for 4 seconds/);
    assert.equal(h.view.run.remove.hidden, true); assert.equal(h.view.run.confirmation.hidden, false);
    assert.equal(h.state.runs[0], ready);
    h.view.focusDeleteConfirmation(); assert.equal(h.doc.activeElement, h.view.run.keep);
    const keep = h.view.run.keep, confirm = h.view.run.confirm;
    h.view.render(h.state); assert.equal(h.doc.activeElement, keep);
    keep.dispatchEvent(new Event("click")); assert.equal(h.actions.at(-1)[0], "KeepRun");
    confirm.focus(); confirm.dispatchEvent(new Event("click")); assert.equal(h.actions.at(-1)[0], "ConfirmDelete");
    h.state.actionBusy = true; h.view.render(h.state);
    assert.equal(h.view.run.confirm.disabled, true); assert.equal(h.view.run.renew.disabled, true);
    assert.equal(h.view.run.keep.disabled, true); assert.equal(h.view.run.confirm.textContent, "Deleting…");
    assert.equal(h.view.run.confirmation.getAttribute("aria-busy"), "true");
    assert.equal(h.view.run.confirm, confirm); assert.equal(h.view.run.keep, keep);
    Object.assign(h.state, {actionBusy: false, error: "Deletion could not be confirmed: Offline"}); h.view.render(h.state);
    assert.equal(h.view.run.confirm.disabled, false); assert.equal(h.view.run.keep.disabled, false);
    assert.equal(h.view.run.confirm.textContent, "Delete run and results");
    assert.notEqual(h.view.run.confirmation.getAttribute("aria-busy"), "true");
    assert.equal(h.view.run.confirmation.hidden, false); assert.equal(h.doc.activeElement, confirm);
    assert.equal(h.view.elements.error.textContent, h.state.error);
    Object.assign(h.state, {actionBusy: false, actionMessage: "Results kept until tomorrow."}); h.view.render(h.state);
    assert.equal(h.view.run.feedback.textContent, h.state.actionMessage);
    ready.status = "deleted"; h.view.render(h.state);
    assert.equal(h.view.run.confirmation.hidden, true); assert.equal(h.view.run.remove.hidden, true);
    assert.equal(h.view.run.renew.hidden, true); assert.equal(h.view.run.inputs.hidden, true);
});

test("choice parameters render each recipe's labels and defaults without coercing values", () => {
    const h = fixture();
    const definitions = [
        {type: "choice", label: "Output detail", choices: [{value: "1", label: "Quick overview"}, {value: "2", label: "Detailed output"}], default: "1"},
        {type: "choice", label: "Display arrangement", choices: [{value: "compact", label: "Compact list"}, {value: "expanded", label: "Expanded cards"}], default: "expanded"},
    ];
    for (const [index, parameter] of definitions.entries()) {
        const recipe = {...model, parameters: {...model.parameters, mode: parameter}};
        h.state.draft = createModelDraft(recipe, {rasters: [raster], area}, `choice-${index}`);
        h.view.render(h.state);
        const control = h.view.setup.parameters.mode;
        assert.equal(control.tagName, "select");
        assert.equal(control.required, true);
        assert.equal(control.value, parameter.default);
        assert.deepEqual(control.children.map(option => ({value: option.value, label: option.textContent})), parameter.choices);
        assert.ok(h.view.setup.fields.querySelectorAll("label").some(label => label.textContent === parameter.label));
        const selected = parameter.choices.find(choice => choice.value !== parameter.default).value;
        control.value = selected; control.dispatchEvent(new Event("change"));
        assert.deepEqual(h.actions.at(-1), ["Edit", {parameters: {...h.state.draft.parameters, mode: selected}}]);
        Object.assign(h.state.draft, h.actions.at(-1)[1]); control.focus(); h.view.render(h.state);
        assert.equal(h.view.setup.parameters.mode, control);
        assert.equal(h.doc.activeElement, control);
        assert.equal(control.value, selected);
    }
});

test("all model controls exist in production markup and progress retains field focus", () => {
    assert.ok(SUMMARY_MARKUP.indexOf('<dialog id="models-clear-dialog"') > SUMMARY_MARKUP.indexOf("</main>"),
        "The deletion dialog must stay visible when its opener’s map workspace is hidden");
    const h = fixture(); const field = h.view.setup.parameters.summary;
    field.value = "mean(a)"; field.focus();
    h.state.runs = [job({status: "running", progress: {phase: "calculating", completed: 5, total: 10, unit: "blocks"}})];
    h.view.render(h.state);
    assert.equal(h.doc.activeElement, field); assert.equal(field.value, "mean(a)"); assert.equal(h.view.setup.parameters.summary, field);
    assert.match(h.view.setup.inputs.area.areaDescription.textContent, /Sampling box/);
    assert.match(h.view.setup.inputs.area.areaDescription.textContent, /W 0\.0000°/);
});

test("ready results show exact integer values and safe CSV/provenance/YAML links", () => {
    const h = fixture(); const id = job().jobId;
    const row = {label: "Total", expression: "sum(a)", state: "ok", value: "9007199254740993", valueType: "integer", aggregates: []};
    h.state.page = "run"; h.state.selectedRun = id; h.state.invocation = invocation;
    h.state.runs = [job({status: "ready", expiresAt: "2099-01-01T00:00:00Z", result: {...statisticsResult, rows: [row], url: `/api/processing/jobs/${id}/result`, provenanceUrl: `/api/processing/jobs/${id}/provenance`}})];
    h.view.render(h.state);
    assert.equal(h.view.run.result.children[1].children[2].textContent.replaceAll(",", ""), row.value);
    assert.equal(h.view.run.cancel.hidden, true); assert.equal(h.view.run.duplicate.disabled, false);
    assert.match(h.view.run.details.run.href, /run-yaml$/);
    h.state.runs[0].status = "expired"; h.state.runs[0].result = null; h.view.render(h.state);
    assert.equal(h.view.run.result.children.length, 0); assert.match(h.view.run.status.textContent, /expired/);
});

test("primary output comes first even when the inventory lists supporting files first", () => {
    const h = fixture(), artifacts = fileManifest();
    const [primary, coverage, provenance] = artifacts.files;
    artifacts.files = [coverage, provenance, primary];
    h.state.page = "run"; h.state.selectedRun = artifacts.jobId;
    h.state.runs = [job({status: "ready", expiresAt: artifacts.expiresAt, result: clipResult, artifacts})];
    h.view.render(h.state);
    const children = h.view.run.result.children;
    assert.equal(children.length, 2);
    assert.equal(children[0].children[0].textContent, clipResult.label);
    const details = children[1];
    assert.equal(details.className, "models-details"); assert.equal(Boolean(details.open), false);
    assert.equal(details.children[0].textContent, "Additional outputs");
    assert.match(details.children[1].children[1].textContent, /Intermediate result/);
    assert.equal(details.children[2].children[0].textContent, provenance.displayName);
    const cards = [children[0], ...details.children.slice(1)];
    assert.deepEqual(cards.map(card => card.children.at(-2).children[1].href), [primary.url, coverage.url, provenance.url]);
    h.state.runs[0].expiresAt = "2000-01-01T00:00:00Z";
    h.view.render(h.state);
    assert.equal(h.view.run.result.children.length, 0);
});

test("run controls and open details remain stable through progress updates", () => {
    const h = fixture(); h.state.page = "run"; h.state.selectedRun = job().jobId; h.state.runs = [job({status: "running"})];
    h.view.render(h.state); const cancel = h.view.run.cancel; cancel.focus(); h.view.run.details.root.open = true;
    h.state.runs[0].progress = {phase: "unfamiliar_stage", description: "Measuring habitat", completed: 3, total: 8, unit: "blocks"}; h.view.render(h.state);
    assert.equal(h.view.run.cancel, cancel); assert.equal(h.doc.activeElement, cancel); assert.equal(h.view.run.details.root.open, true);
    assert.equal(h.view.run.progress.value, 3); assert.equal(h.view.run.status.textContent, "Measuring habitat · 3 of 8 blocks");
    h.state.runs[0].status = "cancelling"; h.view.render(h.state); assert.equal(cancel.disabled, true);
});

test("the inline run name survives progress updates and closes only after a successful save", async () => {
    const h = fixture(), running = job({status: "running"});
    Object.assign(h.state, {page: "run", selectedRun: running.jobId, runs: [running]}); h.view.render(h.state);
    assert.equal(h.view.run.rename.getAttribute("aria-label"), "Rename run");
    assert.equal(h.view.run.rename.children[0].getAttribute("aria-hidden"), "true");
    h.view.run.rename.dispatchEvent(new Event("click"));
    const input = h.view.run.nameInput;
    assert.equal(input.value, running.name); assert.equal(h.doc.activeElement, input);
    input.value = "Cuba biomass";
    running.progress = {phase: "calculating", completed: 3, total: 8}; h.view.render(h.state);
    assert.equal(h.view.run.nameInput, input); assert.equal(input.value, "Cuba biomass"); assert.equal(h.doc.activeElement, input);
    h.view.handlers.onRename = async label => { assert.equal(label, "Cuba biomass"); return false; };
    await h.view.saveRunName(); assert.equal(h.view.run.nameEditor.hidden, false);
    h.state.actionBusy = true; h.state.renamingRun = running.jobId; h.view.render(h.state);
    assert.equal(input.disabled, true); assert.equal(h.view.run.saveName.textContent, "Saving…");
    h.state.actionBusy = false; h.view.handlers.onRename = async () => true;
    await h.view.saveRunName(); assert.equal(h.view.run.nameEditor.hidden, true); assert.equal(h.doc.activeElement, h.view.run.rename);
});

test("run and output headings show complete names with separate download actions", () => {
    const h = fixture(), artifacts = fileManifest();
    const ready = job({status: "ready", expiresAt: artifacts.expiresAt, result: clipResult, artifacts});
    Object.assign(h.state, {page: "runs", runs: [ready]}); h.view.render(h.state);
    const card = h.view.runCards.get(ready.jobId);
    assert.equal(card.button.textContent, ready.name); assert.equal(card.button.title, ready.label);
    assert.equal(card.button.getAttribute("aria-label"), ready.label); assert.match(card.status.textContent, /2026-10-08 00:00:00/);
    Object.assign(h.state, {page: "run", selectedRun: ready.jobId}); h.view.render(h.state);
    assert.equal(h.view.run.title.textContent, ready.name);
    assert.equal(h.view.elements.run.querySelectorAll("summary").some(summary => summary.textContent === "Full name"), false);
    const fileCards = [h.view.run.result.children[0], ...h.view.run.result.children[1].children.slice(1)];
    for (const [index, file] of artifacts.files.entries()) {
        const fileCard = fileCards[index], label = index === 0 ? clipResult.label : file.displayName;
        assert.equal(fileCard.children[0].textContent, label);
        assert.equal(fileCard.children[index === 0 ? 1 : 2].textContent, index === 0 ? clipResult.filename : file.filename);
        const download = fileCard.children.at(-2).children[1];
        assert.equal(download.textContent, "Download");
        assert.equal(download.getAttribute("aria-label"), `Download ${label}`);
        assert.equal(download.href, file.url); assert.equal(download.download, "");
    }
    h.state.runs = [job({...ready, name: "Cuba biomass"})]; h.view.render(h.state);
    assert.equal(h.view.run.title.textContent, "Cuba biomass");
});

test("run history shows distinct complete names and refreshes a renamed run without losing focus", () => {
    const h = fixture(), first = job({name: "Downstream ecosystem beneficiaries"});
    const second = job({jobId: "2".repeat(32), name: first.name, nameTimestamp: "2026_10_08_00_00_01"});
    Object.assign(h.state, {page: "runs", runs: [first, second]}); h.view.render(h.state);
    const firstButton = h.view.runCards.get(first.jobId).button;
    const secondButton = h.view.runCards.get(second.jobId).button;
    assert.equal(firstButton.textContent, first.name);
    assert.equal(secondButton.textContent, second.name);
    assert.equal(firstButton.textContent, secondButton.textContent);
    assert.notEqual(firstButton.getAttribute("aria-label"), secondButton.getAttribute("aria-label"));
    assert.notEqual(h.view.runCards.get(first.jobId).status.textContent, h.view.runCards.get(second.jobId).status.textContent);
    firstButton.focus();
    const renamed = job({...first, name: "Cuba biomass", status: "running", progress: {description: "Measuring biomass"}});
    h.state.runs = [renamed, second]; h.view.render(h.state);
    assert.equal(h.view.runCards.get(first.jobId).button, firstButton);
    assert.equal(h.doc.activeElement, firstButton);
    assert.equal(firstButton.textContent, "Cuba biomass");
    assert.equal(firstButton.title, renamed.label);
    assert.equal(firstButton.getAttribute("aria-label"), renamed.label);
    assert.match(h.view.runCards.get(first.jobId).status.textContent, /^Measuring biomass… ·/);
    firstButton.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.at(-1), ["Run", first.jobId]);

    h.state.page = "setup"; h.view.render(h.state);
    const cancelled = job({...renamed, name: "Estuary survey", status: "cancelled"});
    const newest = job({jobId: "3".repeat(32), name: "New survey", createdAt: "2026-10-09T00:00:00Z"});
    h.state.runs = [newest, cancelled, second]; h.view.render(h.state);
    h.state.page = "runs"; h.view.render(h.state);
    assert.deepEqual(h.view.elements["runs-list"].querySelectorAll("button").map(button => button.textContent),
        [newest.name, cancelled.name, second.name]);
    assert.equal(firstButton.title, cancelled.label);
    assert.equal(firstButton.getAttribute("aria-label"), cancelled.label);
    assert.match(h.view.runCards.get(first.jobId).status.textContent, /^Cancelled ·/);
});

test("file cards show independent opt-in map actions and display loading and map inclusion", () => {
    const h = fixture(), artifacts = fileManifest();
    const rasterFiles = artifacts.files.filter(file => file.mediaType === "image/tiff");
    const firstFile = rasterFiles[0];
    h.state.page = "run"; h.state.selectedRun = artifacts.jobId;
    h.state.runs = [job({status: "ready", expiresAt: artifacts.expiresAt, result: clipResult, artifacts})];
    h.state.outputPreviews = Object.fromEntries(rasterFiles.map(file => [file.artifactId, {canShow: true}]));
    h.view.render(h.state);
    const details = h.view.run.result.children[1], cards = [h.view.run.result.children[0], ...details.children.slice(1)];
    details.open = true;
    for (const [index, file] of rasterFiles.entries()) {
        const card = cards[index], button = card.children.at(-2).children[0], label = index === 0 ? clipResult.label : file.displayName;
        assert.equal(card.children[0].textContent, label);
        assert.equal(card.children.at(-2).children[1].href, file.url);
        assert.equal(button.textContent, "Show on map");
        assert.equal(button.getAttribute("aria-label"), `Show on map: ${label}`);
        button.dispatchEvent(new Event("click"));
        assert.deepEqual(h.actions.at(-1), ["ShowOutput", file.artifactId]);
    }
    const card = cards[0], button = card.children.at(-2).children[0];
    const otherButton = cards[1].children.at(-2).children[0];
    button.focus();
    const actionCount = h.actions.length;
    h.state.outputPreviews[firstFile.artifactId].busy = true; h.view.render(h.state);
    assert.equal(h.view.run.result.children[0], card);
    assert.equal(h.view.run.result.children[1], details); assert.equal(details.open, true);
    assert.equal(h.view.run.result.contains(button), true);
    assert.equal(h.doc.activeElement, button);
    assert.equal(button.textContent, "Adding to map…"); assert.equal(button.getAttribute("aria-disabled"), "true");
    button.dispatchEvent(new Event("click")); assert.equal(h.actions.length, actionCount);
    assert.equal(otherButton.textContent, "Show on map"); assert.equal(otherButton.getAttribute("aria-disabled"), "false");
    h.state.outputPreviews[firstFile.artifactId] = {canShow: true, onMap: true}; h.view.render(h.state);
    assert.equal(button.textContent, "On map"); assert.equal(button.getAttribute("aria-disabled"), "true");
    assert.equal(h.doc.activeElement, button); assert.equal(h.view.run.result.contains(button), true);
    button.dispatchEvent(new Event("click")); assert.equal(h.actions.length, actionCount);
    assert.equal(otherButton.textContent, "Show on map"); assert.equal(otherButton.getAttribute("aria-disabled"), "false");
    const download = card.children.at(-2).children[1]; download.focus();
    h.state.outputPreviews[firstFile.artifactId] = {canShow: true, error: "Could not add this output. Try again."}; h.view.render(h.state);
    assert.equal(h.doc.activeElement, download); assert.equal(h.view.run.result.contains(download), true);
    const error = card.children.at(-1);
    assert.equal(error.hidden, false); assert.match(error.textContent, /Try again/);
    assert.equal(button.getAttribute("aria-disabled"), "false");
    button.dispatchEvent(new Event("click")); assert.equal(h.actions.length, actionCount + 1);
    h.state.outputPreviews[firstFile.artifactId] = {canShow: false}; h.view.render(h.state);
    assert.equal(button.hidden, true); assert.equal(error.hidden, true);
    button.dispatchEvent(new Event("click")); assert.equal(h.actions.length, actionCount + 1);
});

test("model progress uses the supplied description without reading operation phases", () => {
    const progress = {description: "Measuring habitat", completed: 2, total: 5, unit: "regions"};
    Object.defineProperty(progress, "phase", {get: () => assert.fail("Models must not inspect operation phases.")});
    const run = job({model: {...model, id: "unfamiliar-habitat-model"}, status: "running", progress});
    assert.equal(describeModelProgress(run), "Measuring habitat · 2 of 5 regions");
    progress.completed = null; progress.unit = null;
    assert.equal(describeModelProgress(run), "Measuring habitat · 0 of 5 units");
    progress.total = null;
    assert.equal(describeModelProgress(run), "Measuring habitat…");
});

test("reopening a run shows field-measured stage durations and partial work", () => {
    const stage = {phase: "fit", description: "Fitting response models", startedAt: "2026-10-08T00:00:00Z",
        lastProgressAt: "2026-10-08T00:00:03Z", endedAt: "2026-10-08T00:00:04Z", completed: 6, total: 6, unit: "fits"};
    const verification = {phase: "publish", description: "Verifying and publishing output files", startedAt: stage.endedAt,
        lastProgressAt: stage.endedAt, endedAt: null};
    const run = job({status: "running", progress: {phase: "publish", description: verification.description, stages: [stage, verification]}});
    const h = fixture(); Object.assign(h.state, {page: "run", selectedRun: run.jobId, runs: [run]}); h.view.render(h.state);
    assert.equal(h.view.run.status.textContent, "Verifying and publishing output files…");
    assert.equal(h.view.run.stageTimings.hidden, false);
    assert.match(h.view.run.stageList.children[0].textContent, /Fitting response models.*4 sec.*6 of 6 fits/);
    assert.match(h.view.run.stageList.children[1].textContent, /Verifying and publishing output files/);
    run.status = "failed"; verification.endedAt = "2026-10-08T00:00:06Z";
    h.view.render(h.state); assert.equal(h.view.run.status.textContent, "Failed");
    assert.match(h.view.run.stageList.children[1].textContent, /2 sec/);
    verification.endedAt = "2026-10-08T00:00:04.125Z"; h.view.render(h.state);
    assert.match(h.view.run.stageList.children[1].textContent, /Under 1 sec/);
});

test("model stages without a description use a running label while lifecycle states take precedence", () => {
    for (const progress of [{phase: "preparing_polygon_mask"}, {phase: "unfamiliar_stage", description: null}, {}]) {
        assert.equal(describeModelProgress(job({status: "running", progress})), "Running tool…");
        assert.equal(describeModelProgress(job({status: "running", progress: {...progress, completed: 2, total: 5, unit: "blocks"}})), "Running tool · 2 of 5 blocks");
    }
    for (const [status, expected] of Object.entries({queued: "Queued", cancelling: "Cancelling…", ready: "Ready", failed: "Failed",
        cancelled: "Cancelled", interrupted: "Interrupted", expired: "Results expired", deleted: "Deleted"})) {
        assert.equal(describeModelProgress(job({status, expiresAt: "2099-01-01T00:00:00Z", progress: {description: "Measuring habitat"}})), expected);
    }
    assert.equal(describeModelProgress(job({status: "ready", expiresAt: "2000-01-01T00:00:00Z", progress: {description: "Measuring habitat"}})), "Results expired");
});

test("run and history progress render descriptions as text and keep unknown totals indeterminate", () => {
    const h = fixture(), description = '<img src=x onerror="alert(1)">';
    const run = job({status: "running", progress: {phase: "unfamiliar_stage", description, completed: 1, total: 4, unit: "regions"}});
    Object.assign(h.state, {page: "runs", runs: [run]}); h.view.render(h.state);
    Object.assign(h.state, {page: "run", selectedRun: run.jobId}); h.view.render(h.state);
    const status = h.view.run.status, historyStatus = h.view.runCards.get(run.jobId).status;
    assert.equal(status.textContent, `${description} · 1 of 4 regions`);
    assert.equal(historyStatus.textContent, `${description} · 1 of 4 regions · 2026-10-08 00:00:00`);
    for (const node of [status, historyStatus]) {
        assert.equal(node.children.length, 0);
        Object.defineProperty(node, "innerHTML", {set: () => assert.fail("Progress must remain literal text.")});
    }
    h.view.run.progress.setAttribute("value", "1");
    run.progress = {phase: "another_unfamiliar_stage", description: "Checking <strong>habitat</strong>"};
    h.view.render(h.state);
    assert.equal(h.view.run.status, status);
    assert.equal(status.textContent, "Checking <strong>habitat</strong>…");
    assert.equal(h.view.run.progress.hidden, false); assert.equal(h.view.run.progress.getAttribute("value"), null);
    run.progress = {description: "Calculating raster statistics", completed: 2, total: null, unit: "polygons"};
    h.view.render(h.state);
    assert.equal(status.textContent, "Calculating raster statistics · 2 polygons completed");
    assert.equal(h.view.run.progress.getAttribute("value"), null);
    run.progress = {phase: "another_unfamiliar_stage", description: "Checking <strong>habitat</strong>"};
    h.state.page = "runs"; h.view.render(h.state);
    assert.equal(h.view.runCards.get(run.jobId).status, historyStatus);
    assert.equal(historyStatus.textContent, "Checking <strong>habitat</strong>… · 2026-10-08 00:00:00");
});


test("area choices use histogram terminology and follow the map without Update controls", () => {
    const h = fixture();
    const labels = () => h.view.setup.inputs.area.source.children.map(option => option.textContent);
    assert.deepEqual(labels(), ["Choose an area…", "Entire raster", "Visible map area", "Sampling box"]);
    assert.equal(h.view.setup.bounds, undefined); assert.equal(h.view.setup.updateArea, undefined);
    assert.match(h.view.setup.inputs.area.mapHelp.textContent, /Raster histogram to move the box/);
    const box = h.view.setup.inputs.area;
    h.state.draft.inputs.area.area = null;
    h.state.draft.inputs.area.selectionError = "Choose Histogram on the toolbar.";
    h.view.render(h.state);
    assert.equal(h.view.setup.run.disabled, true);
    assert.equal(box.areaDescription.textContent, "Choose Histogram on the toolbar.");
    assert.equal(box.mapHelp.hidden, true, "Do not suggest moving a box that has not been set");
    assert.ok(box.areaDescription.id);
    assert.equal(box.source.getAttribute("aria-describedby"), box.areaDescription.id);
    h.state.draft.inputs.area.area = area;
    h.state.draft.inputs.area.selectionError = "";
    h.view.render(h.state);
    assert.equal(box.mapHelp.hidden, false);
    assert.match(box.areaDescription.textContent, /Sampling box/);
    h.state.draft.inputs.area.areaOrigin = "run"; h.state.draft.inputs.area.areaMode = "captured"; h.view.render(h.state);
    assert.equal(labels().at(-1), "Area from original run"); assert.match(h.view.setup.inputs.area.mapHelp.textContent, /Uses the original area/);
    assert.ok(!box.source.getAttribute("aria-describedby")?.includes(box.areaDescription.id));
    h.state.draft = createModelDraft(model, {rasters: [raster]}, "no-selected-area"); h.view.render(h.state);
    assert.ok(labels().includes("Sampling box"));
    assert.equal(h.view.setup.inputs.area.source.value, "whole");
    assert.equal(h.view.setup.inputs.area.areaDescription.hidden, true);
    h.state.draft.inputs.area.selectionError = "Area check failed."; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.areaDescription.hidden, false);
    assert.equal(h.view.setup.inputs.area.areaDescription.textContent, "Area check failed.");
    h.state.draft.inputs.area.selectionError = "";
    h.state.draft.inputs.area.areaMode = "viewport"; h.state.draft.inputs.area.area = area; h.view.render(h.state);
    assert.equal(h.view.setup.run.disabled, false); assert.match(h.view.setup.inputs.area.mapHelp.textContent, /visible when you choose Run tool/);
    assert.equal(h.view.setup.inputs.area.areaDescription.hidden, false);
    assert.match(h.view.setup.inputs.area.areaDescription.textContent, /^Visible map area · W 0\.0000°/);
    h.state.draft.inputs.area.area = null; h.view.render(h.state); assert.equal(h.view.setup.run.disabled, true);
    for (const [filter, label] of [
        [selection.filter, "Matching features"],
        [{...selection.filter, enabled: false}, "Whole layer"],
        [{...selection.filter, lasso: {type: "Polygon", coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]]}}, "Selected polygons"],
    ]) {
        const area = {kind: "catalogSelection", catalogSelection: {...selection, filter}};
        h.state.draft = createModelDraft(model, {rasters: [raster], area}, "polygon-source");
        h.view.render(h.state);
        assert.equal(labels().at(-1), label);
    }

    const drawing = {kind: "polygonArea", polygonArea: {id: "a".repeat(32), sha256: "b".repeat(64)}};
    h.state.draft = createModelDraft(model, {rasters: [raster], area: drawing}, "drawn-polygons");
    h.view.render(h.state);
    assert.ok(labels().includes("Drawn polygons"));
    assert.equal(h.view.setup.inputs.area.areaDescription.textContent, "Drawn polygons");
});


test("vector setup offers Edit filter and describes the predicate belonging to this run", () => {
    const h = fixture(); h.state.draft.inputs.area.areaMode = "vector"; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.editFilter.disabled, true);
    const source = {key: "view:basins", collectionId: "eolab-mounted-vectors", itemId: "basins", label: "Basins", filter: {enabled: true, match: "all", rules: [{field: "BASIN", operator: "eq", value: "North"}]}};
    h.state.draft.inputs.area.vectors = [source]; h.state.draft.inputs.area.vectorKey = source.key;
    h.state.draft.inputs.area.area = null; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.editFilter.disabled, false); assert.match(h.view.setup.inputs.area.filterDescription.textContent, /BASIN equals "North"/);
    h.view.setup.inputs.area.editFilter.dispatchEvent(new Event("click")); assert.equal(h.actions.at(-1)[0], "EditFilter");
    h.state.draft.inputs.area.filterOpening = true; h.state.draft.inputs.area.filterEditing = true; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.editFilter.disabled, true); assert.equal(h.view.setup.inputs.area.editFilter.textContent, "Opening filter…");
});


test("setup explains how to add a missing raster", () => {
    const h = fixture();
    assert.equal(h.view.setup.rasterSearch, undefined); assert.equal(h.view.setup.vectorSearch, undefined);
    assert.equal(h.view.setup.inputs.raster.reason.hidden, true);
    assert.equal(h.view.setup.inputs.raster.reason.textContent, "");
    assert.equal(h.view.setup.fields.querySelectorAll("p").find(node => node.id === "models-run-name-help").textContent,
        "Results use this name and the run date and time.");
    h.state.draft = createModelDraft(model, {}, "empty-map"); h.view.render(h.state);
    assert.match(h.view.setup.inputs.raster.reason.textContent, /Add a raster to Map layers/);
    assert.match(h.view.setup.inputs.raster.reason.textContent, /add a result from View runs/);
    assert.equal(h.view.setup.inputs.raster.reason.hidden, false);
    assert.equal(h.view.setup.run.disabled, true);
    h.state.draft.sources = [raster]; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.raster.reason.hidden, true);
});


test("vector checks leave Edit filter available and show selection errors next to the count", () => {
    const h = fixture(); const draft = h.state.draft;
    draft.inputs.area.areaMode = "vector"; draft.inputs.area.vectorKey = "view:countries";
    draft.inputs.area.vectors = [{key: "view:countries", collectionId: "vectors", itemId: "countries", label: "Countries"}];
    draft.inputs.area.area = null; draft.inputs.area.selecting = true; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.editFilter.textContent, "Edit filter");
    assert.equal(h.view.setup.inputs.area.editFilter.disabled, false);
    assert.match(h.view.setup.inputs.area.selectedCount.textContent, /Counting features/);
    assert.equal(h.view.setup.inputs.area.vectorStatus.getAttribute("role"), "status");
    assert.equal(h.view.setup.inputs.area.vectorStatus.textContent, "");
    assert.equal(h.view.setup.run.disabled, true);
    draft.inputs.area.selecting = false; draft.inputs.area.selectionError = "Could not read this layer."; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.vectorStatus.textContent, "Could not read this layer.");
    assert.equal(h.view.setup.inputs.area.editFilter.textContent, "Edit filter");
    assert.equal(h.view.setup.inputs.area.editFilter.disabled, false);
    assert.equal(h.view.setup.inputs.area.areaDescription.hidden, true);
});


test("selected features have one prominent count and predicate; removed layers keep their error visible", () => {
    const h = fixture(), draft = h.state.draft;
    const filter = {enabled: true, match: "all", rules: [{field: "NAME", operator: "eq", value: "Cuba"}]};
    draft.inputs.area.areaMode = "vector"; draft.inputs.area.vectorKey = "view:countries";
    draft.inputs.area.vectors = [{key: "view:countries", collectionId: "vectors", itemId: "countries", label: "Countries", filter}];
    draft.inputs.area.area = {kind: "catalogSelection", selection: {filter}}; draft.inputs.area.vectorInfo = {matched: 1, total: 253};
    h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.selectedCount.textContent, "1 of 253 features selected");
    assert.equal(h.view.setup.inputs.area.filterDescription.textContent, 'NAME equals "Cuba"');
    assert.equal(h.view.setup.inputs.area.areaDescription.hidden, true);
    draft.inputs.area.filterEditing = true; h.view.render(h.state);
    assert.equal(h.view.getVectorFilterHost("area").hidden, false);
    assert.equal(h.view.setup.inputs.area.editFilter.getAttribute("aria-expanded"), "true");
    assert.equal(h.view.setup.run.disabled, true);
    draft.inputs.area.vectors = []; draft.inputs.area.vectorKey = ""; draft.inputs.area.area = null;
    draft.inputs.area.selectionError = "Add the vector dataset to Map layers, or choose another dataset."; h.view.render(h.state);
    assert.equal(h.view.setup.inputs.area.selectionCard.hidden, true);
    assert.equal(h.view.setup.inputs.area.areaDescription.hidden, false);
    assert.equal(h.view.setup.inputs.area.areaDescription.textContent, draft.inputs.area.selectionError);
});


test("clip setup shows supported areas and no summary formula", () => {
    const h = fixture(); h.state.draft = createModelDraft(clipModel, {rasters: [raster], area}, "clip"); h.view.render(h.state);
    assert.deepEqual(h.view.setup.inputs.area.source.children.map(option => option.textContent), ["Choose an area…", "Visible map area", "Sampling box"]);
    assert.deepEqual(h.view.setup.parameters, {}); assert.equal(h.view.setup.run.disabled, false);
    const installed = {...clipModel, version: "1.1.0"};
    h.state.draft = createModelDraft(installed, {rasters: [raster], area}, "installed-clip");
    h.view.render(h.state);
    assert.match(h.view.setup.introduction.root.querySelector("p").textContent, /visible map area, a sampling box or selected polygons/);
    const {fields, names, run} = h.view.setup;
    assert.match(fields.querySelector("p").textContent, /GeoTIFF.*original pixel values and grid/);
    assert.deepEqual(fields.querySelectorAll("h3").filter(node => node.parentElement === fields)
        .map(node => node.textContent), ["Inputs", "Output"]);
    assert.equal(names.previews.querySelector("summary").textContent, "Output names and files");
    assert.equal(Boolean(names.previews.open), false);
    assert.equal(names.previews.contains(run), false);
    assert.equal(run.disabled, false);
});

test("water setups keep scientific constraints and warnings outside the collapsed guide", () => {
    const h = fixture();
    const flow = {...model, id: "polygon-flow-area", title: "Upstream and downstream area"};
    h.state.draft = createModelDraft(flow, {rasters: [raster], area}, "flow");
    h.view.render(h.state);
    assert.match(h.view.setup.fields.querySelector("p").textContent, /square cells.*excludes the starting cells/);
    const storm = {...model, id: "outlet-storm-runoff", title: "Compare storm runoff upstream of a selected outlet"};
    h.state.draft = createModelDraft(storm, {rasters: [raster], area}, "storm");
    h.view.render(h.state);
    const {fields, run} = h.view.setup;
    const caution = fields.querySelectorAll("p").find(node => node.textContent.includes("local gauges"));
    assert.ok(caution && !caution.closest("details"));
    assert.match(caution.textContent, /water that reaches the intake/);
    assert.equal(fields.contains(run), true);
    assert.match(h.view.elements["setup-heading"].querySelector("use").getAttribute("href"), /#outlet-storm-runoff$/);
    h.state.page = "runs";
    h.view.render(h.state);
    assert.equal(h.view.elements["setup-heading"].hidden, true);
});

test("clip results offer a GeoTIFF with dimensions and expire correctly", () => {
    const h = fixture(), id = job().jobId;
    h.state.page = "run"; h.state.selectedRun = id;
    h.state.invocation = {...invocation, model: {...clipModel, definition: clipModel}, parameters: {}};
    h.state.runs = [job({model: clipModel, status: "ready", expiresAt: "2099-01-01T00:00:00Z", result: clipResult, artifacts: fileManifest()})];
    h.view.render(h.state);
    assert.equal(h.view.run.result.children[0].children[0].textContent, "Clipped raster");
    assert.equal(h.view.run.result.children[0].children[1].textContent, clipResult.filename);
    assert.equal(h.view.run.result.children[0].children[2].textContent, "10 × 10 pixels · 90 valid pixels");
    h.state.runs[0].status = "expired"; h.view.render(h.state); assert.equal(h.view.run.result.children.length, 0);
});

test("result cards use captured YAML labels for unfamiliar models", () => {
    for (const output of [clipResult, statisticsResult, timeSeriesResult]) {
        const h = fixture(); h.state.page = "run"; h.state.selectedRun = job().jobId;
        h.state.runs = [job({model: {...model, id: "habitat-model"}, status: "ready", expiresAt: "2099-01-01T00:00:00Z",
            result: {...output, name: "habitat", label: "Habitat output <script>"}})];
        h.view.render(h.state);
        const first = h.view.run.result.children[0];
        assert.equal(output.kind === "statistics" ? first.textContent : first.children[0].textContent, "Habitat output <script>");
    }
});

test("time-series history distinguishes a clicked pixel from mixed area calculations", () => {
    for (const id of [seriesModel.id, "temporal-raster-stack"]) for (const mixed of [false, true]) {
        const h = fixture();
        const calculations = [{label: "stat-1", expression: "pixelValue(a)"}];
        if (mixed) calculations.push({label: "stat-2", expression: "mean(a)"});
        const model = {...seriesModel, id, inputs: {area: {type: "summary_area", label: "Analysis area"},
            metrics: {type: "temporal_stack_metrics", label: "Statistics and clicked point"}}};
        const run = job({model, status: "ready", expiresAt: "2099-01-01T00:00:00Z", result: {...timeSeriesResult, calculations}});
        Object.assign(h.state, {page: "run", selectedRun: run.jobId, runs: [run],
            invocation: {model: {...model, definition: model}, parameters: {}, inputs: {
                area: {kind: "wholeRaster"}, metrics: {calculations, pixelPoint: {longitude: -63, latitude: -4}},
            }}});
        h.view.render(h.state);
        const inputs = h.view.run.inputsBody.children[0].children.map(node => node.textContent).join(" ");
        assert.match(inputs, /Clicked pixel.*latitude -4°.*longitude -63°/);
        assert.match(inputs, /Pixel value/);
        assert.doesNotMatch(inputs, /Saved polygon selection|stat-1/);
        assert.equal(inputs.includes("Entire raster"), mixed);
        const labels = h.view.run.result.children[0].children.map(node => node.textContent);
        assert.ok(labels.includes("Statistic: Pixel value"));
        assert.equal(labels.includes("Statistic: Mean"), mixed);
    }
});

test("saved raster statistics keep names that resemble built-in statistics or row IDs", () => {
    const h = fixture();
    const calculations = [{label: "count", expression: "count(a > 10)"}, {label: "stat-2", expression: "mean(a)"}];
    const model = {...seriesModel, id: "temporal-raster-stack",
        inputs: {metrics: {type: "temporal_stack_metrics", label: "Statistics"}}};
    const run = job({model, status: "ready", expiresAt: "2099-01-01T00:00:00Z", result: {...timeSeriesResult, calculations}});
    Object.assign(h.state, {page: "run", selectedRun: run.jobId, runs: [run],
        invocation: {model: {...model, definition: model}, parameters: {}, inputs: {metrics: {calculations}}}});
    h.view.render(h.state);
    const inputs = h.view.run.inputsBody.children[0].children.map(node => node.textContent);
    const results = h.view.run.result.children[0].children.map(node => node.textContent);
    for (const {label, expression} of calculations) {
        assert.ok(inputs.includes(label + " · " + expression), inputs.join(" "));
        assert.ok(results.includes("Statistic: " + label), results.join(" "));
    }
});

test("time-series runs show saved coverage, their statistic and the ordinary CSV download", () => {
    const h = fixture(), artifacts = fileManifest();
    artifacts.files = [{...artifacts.files[0], name: timeSeriesResult.name, label: timeSeriesResult.label,
        filename: timeSeriesResult.filename, mediaType: timeSeriesResult.mediaType, bytes: timeSeriesResult.bytes}];
    artifacts.totalBytes = timeSeriesResult.bytes;
    const run = job({model: seriesModel, status: "ready", expiresAt: artifacts.expiresAt, result: timeSeriesResult, artifacts});
    Object.assign(h.state, {page: "run", selectedRun: run.jobId, runs: [run],
        invocation: {model: {...seriesModel, definition: seriesModel}, parameters: {}, inputs: {
            source: {collectionId: "eolab-temporal-datasets", itemId: "weather", variable: "temperature",
                startTime: "2000-01-01T00:00:00Z", endTime: "2000-01-04T00:00:00Z"}, area, statistic: "mean",
        }}});
    h.view.render(h.state);
    const card = h.view.run.result.children[0];
    assert.equal(card.className, "models-result");
    const text = card.children.map(node => node.textContent);
    for (const value of ["Area time series", "series.csv", "Statistic: Mean", "Units: K", "Observations: 3",
        "First observation: 2000-01-01 00:00:00 UTC", "Last observation: 2000-01-03 12:00:00 UTC"])
        assert.ok(text.includes(value), value);
    assert.ok(text.includes("The CSV contains each calculation's value and valid pixel count for every available observation."));
    assert.deepEqual(h.view.run.inputsBody.children[0].children.slice(-2).map(node => node.textContent), ["Statistic", "Mean"]);
    const actions = card.children.at(-2);
    assert.equal(actions.children[0].hidden, true);
    assert.equal(actions.children[1].textContent, "Download");
    assert.equal(actions.children[1].href, artifacts.files[0].url);
    assert.equal(h.actions.length, 0);
});


/** Render a temporal recipe with real draft construction and admitted Catalog metadata.
 * @return {Object} Existing view harness with a complete period independent of map imagery.
 */
function temporalFixture() {
    const h = fixture();
    const recipe = {...model, id: "vegetation-period", title: "Vegetation over a period", parameters: {}, inputs: {
        observations: {type: "temporal_interval", label: "Dataset and period"},
        region: {type: "summary_area", label: "Analysis area"},
        statistic: {type: "temporal_reduction", label: "Period statistic"},
    }, steps: [{id: "calculate", operation: "another.period-implementation.v2", inputs: {
        precipitation: {value: {inputUnit: "kg m**-2 s**-1", outputUnit: "mm", factor: 1}},
    }}]};
    const dataset = {collectionId: "eolab-temporal-datasets", itemId: "vegetation", label: "Vegetation observations"};
    const draft = createModelDraft(recipe, {temporalDatasets: [dataset], area}, "temporal-draft");
    Object.assign(draft.temporal, {datasetKey: modelSourceKey(dataset), variable: "vegetation_index", periodMode: "times",
        startTime: "2020-01-01T00:00", endTime: "2020-02-01T00:00",
        item: {collection: dataset.collectionId, id: dataset.itemId, properties: {title: "Vegetation observations", "cube:variables": {
            vegetation_index: {description: "Vegetation index", unit: "1", "eolab:time_support": "instantaneous"},
            precipitation: {description: "Precipitation rate", unit: "kg m-2 s-1", "eolab:time_support": "mean_rate"},
        }}}, choices: {months: ["2020-01", "2020-02"], month: "2020-01",
            times: ["2020-01-01T04:30:00.000Z", "2020-01-02T09:15:00.000Z", "2020-01-04T16:45:00.000Z"]}});
    h.state.draft = draft; h.view.render(h.state);
    return {...h, draft, controls: h.view.setup.temporal};
}

test("temporal recipes show UTC period fields and reuse area choices without an ordinary raster", () => {
    const h = temporalFixture(), controls = h.controls;
    assert.equal(h.view.setup.inputs.raster, undefined);
    assert.equal(h.view.setup.run.textContent, "Run tool");
    assert.equal(h.view.setup.run.disabled, false);
    assert.deepEqual(h.view.setup.inputs.region.source.children.map(option => option.textContent),
        ["Choose an area…", "Entire raster", "Visible map area", "Sampling box"]);
    assert.match(h.view.setup.inputs.region.mapHelp.textContent, /Run tool/);
    assert.equal(controls.period.startDate.type, "text"); assert.equal(controls.period.endDate.type, "text");
    assert.equal(controls.period.startDate.placeholder, "YYYY-MM-DD");
    assert.equal(controls.period.startDatePicker.type, "date");
    assert.equal(controls.period.startTime.type, "time"); assert.equal(controls.period.startTime.step, "any");
    assert.equal(controls.period.endTime.type, "time"); assert.equal(controls.period.endTime.step, "any");
    assert.equal(controls.period.startTime.parentNode.textContent, "Start time (UTC)");
    assert.equal(controls.period.endTime.parentNode.textContent, "End time (excluded, UTC)");
    assert.deepEqual(controls.period.periodMode.children.map(option => option.textContent), ["Whole year", "Whole month", "Date range", "Exact times"]);
    assert.equal(controls.statistic.parentNode.textContent, "Period statistic");
    assert.equal(controls.dataset.children[1].textContent, "Vegetation observations");
    assert.equal(controls.variable.children[1].textContent, "Vegetation index (1)");
    assert.equal(controls.variable.children[2].disabled, false);
    assert.equal(Boolean(controls.availability.open), false);
    assert.match(controls.coverage.textContent, /^3 observations in 2020-01/);
    assert.match(controls.coverage.textContent, /UTC/);
    assert.match(controls.reductionHelp.textContent, /Result units: 1/);
    assert.match(controls.reductionHelp.textContent, /second map counts valid observations/);
    assert.equal(controls.percentileField.hidden, true); assert.equal(controls.percentile.disabled, true);
});

test("time entry modes expose only their own required fields and describe the captured UTC period", () => {
    const h = temporalFixture(), controls = h.controls;
    const groups = {month: [controls.period.selectedMonth], days: [controls.period.firstDay, controls.period.lastDay],
        times: [controls.period.startDate, controls.period.startTime, controls.period.endDate, controls.period.endTime]};
    for (const mode of ["year", "month", "days", "times"]) {
        h.draft.temporal.periodMode = mode; h.view.render(h.state);
        assert.equal(controls.period.periodMode.value, mode);
        for (const [name, inputs] of Object.entries(groups)) {
            for (const input of inputs) assert.equal(input.disabled, name !== mode);
        }
        assert.equal(controls.period.selectedYear.disabled, !["year", "month"].includes(mode));
        assert.equal(controls.period.firstDayPicker.disabled, mode !== "days");
        assert.equal(controls.period.startDatePicker.disabled, mode !== "times");
    }
    assert.equal(controls.period.selectedMonth.value, "01"); assert.equal(controls.period.selectedYear.value, "2020");
    assert.equal(controls.period.selectedMonth.children.length, 12);
    assert.equal(controls.period.firstDay.type, "text"); assert.equal(controls.period.lastDay.type, "text");
    assert.equal(controls.period.firstDay.value, "2020-01-01"); assert.equal(controls.period.lastDay.value, "2020-01-31");
    assert.equal(controls.period.lastDay.parentNode.parentNode.children[0].textContent, "Last day (included)");
    assert.equal(h.actions.length, 0);
});

test("temporal edits and availability actions preserve focused dates and never submit a run", () => {
    const h = temporalFixture(), controls = h.controls;
    assert.equal(controls.retryDates.hidden, true);
    assert.equal(controls.retryDataset.hidden, true);
    controls.availability.open = true;
    controls.period.startTime.focus(); controls.period.startTime.value = "03:27:41.250";
    controls.period.startTime.dispatchEvent(new Event("input"));
    assert.deepEqual(h.actions.at(-1), ["TemporalEdit", {startTime: "2020-01-01T03:27:41.250"}]);
    Object.assign(h.draft.temporal, h.actions.at(-1)[1]);
    h.draft.temporal.loading = true; h.view.render(h.state);
    assert.equal(h.view.setup.temporal, controls); assert.equal(h.doc.activeElement, controls.period.startTime);
    assert.equal(controls.period.startTime.value, "03:27:41.250");
    assert.equal(controls.availability.open, true); assert.equal(controls.retryDates.hidden, true);
    assert.equal(controls.sourceRoot.getAttribute("aria-busy"), "true");
    h.draft.temporal.loading = false; h.view.render(h.state);
    controls.month.value = "2020-02"; controls.month.dispatchEvent(new Event("change"));
    controls.useMonth.dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.at(-2), ["TemporalMonth", "2020-02"]);
    assert.equal(h.actions.at(-1)[0], "UseTemporalMonth");
    assert.equal(h.draft.temporal.endTime, "2020-02-01T00:00");
    assert.equal(h.actions.some(([action]) => action === "Submit"), false);
    h.view.setup.form.dispatchEvent(new Event("submit", {cancelable: true}));
    assert.equal(h.actions.at(-1)[0], "Submit");
});

test("temporal validation and statistic settings remain local to the relevant controls", () => {
    const h = temporalFixture(), controls = h.controls;
    controls.statistic.value = "percentile"; controls.statistic.dispatchEvent(new Event("change"));
    assert.deepEqual(h.actions.at(-1), ["Edit", {reduction: {reducer: "percentile", percentile: 90}}]);
    h.draft.reduction.reducer = "percentile"; h.view.render(h.state);
    assert.equal(controls.percentileField.hidden, false); assert.equal(controls.percentile.disabled, false);
    controls.percentile.value = "97.5"; controls.percentile.dispatchEvent(new Event("input"));
    assert.deepEqual(h.actions.at(-1), ["Edit", {reduction: {reducer: "percentile", percentile: 97.5}}]);
    h.draft.reduction.percentile = 101; h.view.render(h.state);
    assert.match(controls.reductionStatus.textContent, /0 to 100/); assert.equal(h.view.setup.run.disabled, true);
    h.draft.reduction = {reducer: "stdev", percentile: 101}; h.view.render(h.state);
    assert.equal(controls.percentileField.hidden, true); assert.equal(controls.reductionStatus.hidden, true);
    assert.match(controls.reductionHelp.textContent, /population formula/); assert.equal(h.view.setup.run.disabled, false);
    h.draft.temporal.endTime = h.draft.temporal.startTime; h.view.render(h.state);
    assert.match(controls.status.textContent, /end must be later/); assert.equal(h.view.setup.run.disabled, true);
    h.draft.temporal.endTime = "2020-02-01T00:00";
    h.draft.temporal.choices = {months: ["2020-01"], month: "2020-01", times: []}; h.view.render(h.state);
    assert.match(controls.coverage.textContent, /No observations this month/);
    assert.equal(controls.useMonth.disabled, true); assert.equal(h.view.setup.run.disabled, false);
    h.draft.temporal.datesError = "Available dates could not be loaded. Try again."; h.view.render(h.state);
    assert.match(controls.coverage.textContent, /Available dates could not be loaded/);
    assert.equal(controls.retryDates.hidden, false);
    h.draft.temporal.datasets[0].available = false; h.view.render(h.state);
    assert.equal(controls.retryDates.hidden, true);
    assert.equal(h.view.setup.run.disabled, false);
    h.draft.temporal.error = "The selected dataset is no longer in Map layers."; h.view.render(h.state);
    assert.match(controls.status.textContent, /no longer in Map layers/); assert.equal(h.view.setup.run.disabled, true);
});

test("area-series setup describes spatial statistics and complete overlapping intervals without period-map controls", () => {
    const h = fixture();
    const dataset = {collectionId: "eolab-temporal-datasets", itemId: "observations", label: "Weather observations"};
    const draft = createModelDraft(seriesModel, {temporalDatasets: [dataset], area}, "series-draft");
    Object.assign(draft.temporal, {datasetKey: modelSourceKey(dataset), variable: "temperature", periodMode: "times",
        startTime: "2000-01-31T23:30", endTime: "2000-02-01T01:10",
        item: {collection: dataset.collectionId, id: dataset.itemId, properties: {title: dataset.label, "cube:variables": {
            temperature: {description: "Air temperature", unit: "K", "eolab:time_support": "instantaneous"},
            rain: {description: "Rainfall rate", unit: "mm/day", "eolab:time_support": "mean_rate"},
            energy: {description: "Stored energy", unit: "J m-2", "eolab:time_support": "accumulation"},
        }}}});
    h.state.draft = draft; h.view.render(h.state);
    const controls = h.view.setup.temporal;
    assert.equal(h.view.setup.inputs.raster, undefined);
    assert.equal(controls.period.startTime.parentNode.textContent, "Start time (UTC)");
    assert.equal(controls.period.endTime.parentNode.textContent, "End time (excluded, UTC)");
    assert.equal(controls.statistic.parentNode.textContent, "Statistic");
    assert.ok(controls.variable.children.slice(1).every(option => !option.disabled));
    assert.deepEqual(controls.statistic.children.map(option => option.value), ["mean", "sum", "min", "max", "stdev", "count"]);
    assert.match(controls.periodHelp.textContent, /includes the start|at or after.*start/i);
    assert.match(controls.periodHelp.textContent, /excludes the end|before.*end/i);
    assert.match(controls.reductionHelp.textContent, /equal weight/i);
    assert.match(controls.reductionHelp.textContent, /CSV/);
    assert.doesNotMatch(controls.reductionHelp.textContent, /second map/);
    for (const variable of ["rain", "energy"]) {
        draft.temporal.variable = variable; draft.reduction.reducer = "count"; h.view.render(h.state);
        assert.match(controls.periodHelp.textContent, /overlap/i);
        assert.match(controls.periodHelp.textContent, /full|complete/i);
        assert.match(controls.periodHelp.textContent, /prorat|scal/i);
        assert.match(controls.reductionHelp.textContent, /cells/);
        assert.equal(controls.percentileField.hidden, true); assert.equal(controls.percentile.disabled, true);
        assert.equal(controls.period.startTime.step, "any"); assert.equal(controls.period.endTime.step, "any");
        assert.equal(h.view.setup.run.disabled, false);
    }
    draft.reduction.reducer = "stdev"; h.view.render(h.state);
    assert.match(controls.reductionHelp.textContent, /population/i);
    assert.match(controls.reductionHelp.textContent, /J m-2/);
    assert.equal(h.actions.length, 0);
});

test("precipitation controls explain duration totals and round changed dates visibly across calendar boundaries", () => {
    const h = temporalFixture(), controls = h.controls;
    h.draft.temporal.item.properties["cube:variables"].precipitation.unit = "kg m**-2 s**-1";
    h.draft.temporal.variable = "precipitation"; h.draft.reduction.reducer = "precipitation_total";
    h.view.render(h.state);
    assert.equal(controls.variable.children[2].disabled, false);
    assert.equal(controls.statistic.children.at(-1).textContent, "Total precipitation (mm)");
    assert.equal(controls.period.startTime.step, "3600"); assert.equal(controls.period.endTime.step, "3600");
    assert.match(controls.periodHelp.textContent, /30 minutes rounded up/);
    assert.match(controls.availabilityHelp.textContent, /observation labels, not the boundaries/);
    assert.match(controls.reductionHelp.textContent, /seconds it covers within your dates/);
    assert.match(controls.reductionHelp.textContent, /partial interval.*rate stayed constant/);
    assert.match(controls.reductionHelp.textContent, /converted to mm/);
    assert.match(controls.reductionHelp.textContent, /omitted, not filled with zero/);
    assert.match(controls.reductionHelp.textContent, /counts valid available observations/);
    controls.period.endDate.value = "2020-02-29";
    controls.period.endTime.focus(); controls.period.endTime.value = "23:30";
    controls.period.endTime.dispatchEvent(new Event("change"));
    assert.equal(controls.period.endDate.value, "2020-03-01"); assert.equal(controls.period.endTime.value, "00:00");
    assert.deepEqual(h.actions.at(-1), ["TemporalEdit", {endTime: "2020-03-01T00:00"}]);
    controls.period.startDate.value = "2019-12-31";
    controls.period.startTime.focus(); controls.period.startTime.value = "23:29:59.999";
    controls.period.startTime.dispatchEvent(new Event("blur"));
    assert.equal(controls.period.startDate.value, "2019-12-31"); assert.equal(controls.period.startTime.value, "23:00");
    assert.deepEqual(h.actions.at(-1), ["TemporalEdit", {startTime: "2019-12-31T23:00"}]);
    h.draft.reduction.reducer = "mean"; h.view.render(h.state);
    assert.equal(controls.period.startTime.step, "any"); assert.equal(controls.period.endTime.step, "any");
    assert.match(controls.periodHelp.textContent, /overlapping observation in full.*Dates stay exact/);
    assert.match(controls.reductionHelp.textContent, /equal weight.*Result units: kg m\*\*-2 s\*\*-1/);
    assert.doesNotMatch(controls.reductionHelp.textContent, /converted to mm/);
    assert.equal(h.actions.some(([action]) => action === "Submit"), false);
});

test("saved temporal run inputs describe the captured interval and statistic independently of map changes", () => {
    const h = temporalFixture();
    const period = {collectionId: "eolab-temporal-datasets", itemId: "vegetation", variable: "vegetation_index",
        startTime: "2020-01-01T03:27:41.250Z", endTime: "2020-01-04T18:00:00.000Z"};
    h.state.page = "run"; h.state.selectedRun = job().jobId; h.state.runs = [job({model: h.draft.model})];
    h.state.invocation = {model: {...h.draft.model, definition: h.draft.model}, parameters: {},
        inputs: {observations: period, region: area, statistic: {reducer: "percentile", percentile: 97.5}}};
    h.view.render(h.state);
    const details = h.view.run.inputsBody.children[0].children;
    assert.match(details[1].textContent, /vegetation_index/);
    assert.match(details[1].textContent, /2020-01-01T03:27:41.250Z/);
    assert.match(details[1].textContent, /2020-01-04T18:00:00.000Z/);
    assert.equal(details[5].textContent, "Percentile 97.5");
    h.draft.temporal.variable = "precipitation"; h.draft.temporal.startTime = "2025-01-01T00:00";
    h.view.render(h.state);
    assert.equal(h.view.run.inputsBody.children[0].children[1], details[1]);
    assert.match(details[1].textContent, /vegetation_index/);
});

test("completed period maps acquire a descriptive title from saved inputs, not the current draft", () => {
    const h = temporalFixture(), artifacts = fileManifest();
    const result = {...clipResult, label: "Period map"};
    Object.assign(h.state, {page: "run", selectedRun: artifacts.jobId,
        runs: [job({model: h.draft.model, status: "ready", expiresAt: artifacts.expiresAt, result, artifacts})]});
    h.view.render(h.state);
    assert.equal(h.view.run.result.children[0].children[0].textContent, "Period map");
    h.state.invocation = {model: {...h.draft.model, definition: h.draft.model}, parameters: {}, inputs: {
        observations: {collectionId: "eolab-temporal-datasets", itemId: "vegetation", variable: "vegetation_index",
            startTime: "2020-01-01T00:00:00Z", endTime: "2020-02-01T00:00:00Z"},
        region: area, statistic: {reducer: "mean"},
    }};
    h.state.outputPreviews = {[artifacts.files[0].artifactId]: {canShow: true}};
    h.view.render(h.state);
    const card = h.view.run.result.children[0], actions = card.children.at(-2);
    const title = "Mean · vegetation index · January 2020";
    assert.equal(card.children[0].textContent, title);
    assert.equal(actions.children[0].getAttribute("aria-label"), `Show on map: ${title}`);
    assert.equal(actions.children[1].getAttribute("aria-label"), `Download ${title}`);
    assert.equal(actions.children[1].href, artifacts.files[0].url);
    actions.children[0].dispatchEvent(new Event("click"));
    assert.deepEqual(h.actions.at(-1), ["ShowOutput", artifacts.files[0].artifactId]);
    h.draft.temporal.variable = "precipitation"; h.draft.reduction.reducer = "max";
    h.view.render(h.state);
    assert.equal(h.view.run.result.children[0], card);
    assert.equal(card.children[0].textContent, title);
});

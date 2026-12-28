import test from "node:test";
import assert from "node:assert/strict";
import { ModelsController } from "../../src/models/controller.js";
import { ModelsView } from "../../src/models/view.js";
import { captureModelSubmission } from "../../src/models/inputs.js";
import { ProcessingApiClient } from "../../src/processing/api.js";
import { SummaryControlDocument } from "../../test-support/processing/summary-document.js";
import { downstreamModel, raster, selection, job, fileManifest, runRasterLayer, previewText } from "../../test-support/models/fixtures.js";

/** Flush asynchronous discovery and selection callbacks.
 * @return {Promise<void>} Resolves after pending promise reactions.
 */
const settle = () => new Promise(resolve => setImmediate(resolve));

/** Compose the real Models controller and view with explicit external boundaries.
 * @param {Object} [overrides={}] Controlled API responses.
 * @return {Object} Components, context and captured user actions.
 */
function fixture(overrides = {}) {
    const requests = [], filters = [], cancelled = [], values = new Map();
    const context = {rasters: [structuredClone(raster)], vectors: [{...selection, geometryKind: "polygon", key: "view:starting-areas", itemId: "starting-areas", label: "Starting areas"}]};
    const api = {submitModelRun: async value => { requests.push(value); return job(); }, getJob: async () => job(),
        readModelInvocation: async () => ({model: {...downstreamModel, definition: downstreamModel}, inputs: requests[0].inputs, parameters: requests[0].parameters, label: "Saved run"}), ...overrides};
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const jobs = {subscribe: () => () => {}, tracked: new Set(), schedule() {}, accept() {}, action: async (id, action) => { cancelled.push([id, action]); return job({status: "cancelled"}); }};
    let id = 0;
    const controller = new ModelsController({api, jobs, view, getContext: () => context,
        prepareVector: async source => ({selection: {...selection, itemId: source.itemId, filter: source.filter}, matched: 1, total: 3}),
        editVectorFilter: request => { filters.push(request); }, closeVectorFilter: () => {},
        applyMapFilter: async (source, area) => {
            context.vectors.find(value => value.key === source.key).filter = area.selection.filter;
            controller.refreshMapLayers(); return area.selection.filter;
        },
        onOpen: () => {}, onClose: () => {}, storage: {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)},
        newId: () => String(++id).padStart(32, "0")});
    controller.state.library = [downstreamModel]; controller.setActive(true); controller.chooseModel(downstreamModel);
    return {controller, view, doc, context, api, requests, filters, cancelled};
}

/** Choose the model's two user inputs without any hydrology discovery request.
 * @param {Object} harness Model controller and explicit map sources.
 * @return {Promise<void>} Resolves after the selected vector has been captured.
 */
async function chooseInputs(harness) {
    harness.controller.editInput("people", {raster: harness.context.rasters[0]});
    await harness.controller.chooseVector("start", harness.context.vectors[0].key);
}

test("model-configured hydrology has no setup control or eligibility request", async () => {
    const h = fixture(); await settle();
    assert.equal(h.controller.state.draft.inputs.people.raster, null);
    assert.equal(h.controller.state.draft.inputs.start.area, null);
    assert.equal(h.view.setup.run.disabled, true);
    assert.equal(h.view.setup.hydrology, undefined);
    assert.equal(h.view.setup.fields.children.some(node => node.className === "models-hydrology"), false);
    await chooseInputs(h);
    const {fields, label} = h.view.setup;
    const names = fields.children.at(-2), supporting = names.querySelector("details");
    assert.equal(Boolean(supporting.open), false);
    supporting.open = true;
    label.value = "Tawau pilot";
    label.dispatchEvent(new Event("input"));
    assert.equal(names.querySelector("details").open, true);
    assert.match(previewText(names), /2 map layers and their downloads/);
    assert.match(previewText(names), /Positive raster values within the downstream area · Tawau pilot · \[date and time\]/);
    assert.match(previewText(names), /Downstream area including the buffer · Tawau pilot · \[date and time\]/);
    assert.doesNotMatch(previewText(names), /Raster statistic for the downstream area ·/);
    assert.deepEqual(names.querySelectorAll("code").map(previewText), [
        "masked_values_tawau-pilot_[date_time].tif", "coverage_tawau-pilot_[date_time].tif",
        "statistics_tawau-pilot_[date_time].csv", "routing_dem_[area]_tawau-pilot_[date_time].tif",
        "provenance_tawau-pilot_[date_time].json",
    ]);
    assert.equal(h.view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(Object.keys(h.requests[0].inputs).sort(), ["people", "start"]);
    assert.deepEqual(h.requests[0].model, {id: downstreamModel.id, version: downstreamModel.version, definitionSha256: downstreamModel.definitionSha256});
    assert.equal(h.controller.state.error, "");
});

test("explicit vector and values choices capture the YAML-named inputs and selected filter", async () => {
    const h = fixture(); await chooseInputs(h);
    const draft = h.controller.state.draft;
    assert.equal(draft.inputs.people.raster.itemId, raster.itemId);
    assert.equal(draft.inputs.start.vectorInfo.matched, 1);
    assert.equal(h.view.setup.run.disabled, false);
    assert.deepEqual(h.view.setup.inputs.start.source.querySelectorAll("option").map(option => option.value),
        ["", `vector:${h.context.vectors[0].key}`, `raster:${JSON.stringify([raster.collectionId, raster.itemId])}`]);
    await h.controller.openVectorFilter("start");
    const filter = {...selection.filter, rules: [{field: "NAME", operator: "eq", value: "Cuba"}]};
    await h.filters[0].apply(filter); h.filters[0].complete();
    await h.controller.submit();
    assert.deepEqual(h.requests[0].inputs.start.selection.filter, filter);
    assert.deepEqual(h.requests[0].inputs.people, {collectionId: raster.collectionId, itemId: raster.itemId});
    assert.equal(h.requests[0].parameters.summary, "sum(a)");
    h.context.vectors[0].filter.rules = []; h.context.rasters = []; h.controller.refreshMapLayers(); h.controller.setActive(false);
    assert.deepEqual(h.requests[0].inputs.start.selection.filter, filter);
    assert.deepEqual(h.cancelled, []);
});

test("raster masks have positive-cell semantics, do not follow map clicks, and reject removed inputs", async () => {
    const h = fixture(); await chooseInputs(h);
    const upload = {kind: "uploadedRaster", uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", label: "Uploaded mask"};
    h.context.rasters.push(upload, {...raster, itemId: "start", label: "Starting mask", visible: false});
    h.controller.refreshMapLayers();
    const choices = h.view.setup.inputs.start.source.querySelectorAll("option");
    assert.equal(choices.some(option => option.textContent.includes(upload.label)), true);
    h.controller.chooseArea("start", "raster");
    h.controller.editInput("start", {maskRaster: upload});
    assert.equal(h.view.setup.run.disabled, false);
    const uploaded = captureModelSubmission(h.controller.state.draft, "a".repeat(32));
    assert.deepEqual(uploaded.inputs.start, {kind: "raster", source: {kind: "uploadedRaster", uploadId: upload.uploadId}});
    const north = {...upload, sourceName: "Mask", label: "North", visible: true};
    const south = {...north, uploadId: "17cee041-199c-4096-baf5-e7ed564c2cb3", label: "South"};
    const start = h.view.setup.inputs.start;
    h.context.rasters.splice(1, 1, north, {...north, label: "North outline", visible: false}, south, {...south, label: "South outline"});
    h.controller.refreshMapLayers();
    const masks = start.source.querySelectorAll("option").filter(option => option.textContent.includes("Raster mask"));
    assert.equal(masks.length, 2);
    assert.equal(masks[0].textContent, "North, North outline · Mask (2) · Raster mask");
    assert.equal(masks[1].textContent, "South, South outline · Mask (1) · Raster mask");
    const values = h.view.setup.inputs.people.source;
    assert.deepEqual(values.querySelectorAll("option").filter(option => option.parentElement.label === "Your uploads")
        .map(option => option.textContent), ["North, North outline · Mask (2)", "South, South outline · Mask (1)"]);
    start.source.value = masks[1].value;
    start.source.dispatchEvent(new Event("change"));
    assert.equal(captureModelSubmission(h.controller.state.draft, "south").inputs.start.source.uploadId, south.uploadId);
    start.source.value = masks[0].value;
    start.source.dispatchEvent(new Event("change"));
    assert.equal(start.rasterReason.textContent, "Mask (2) · 2 on map · 1 visible · North, North outline");
    assert.ok(start.source.getAttribute("aria-describedby").split(" ").includes(start.rasterReason.id));
    start.source.focus();
    north.visible = false;
    h.context.rasters.reverse();
    h.controller.refreshMapLayers();
    assert.equal(h.doc.activeElement, start.source);
    assert.equal(start.source.value, masks[0].value);
    assert.equal(start.rasterReason.textContent, "Mask (2) · 2 on map · 0 visible · North, North outline");
    assert.ok(values.querySelectorAll("option").some(option => option.textContent === "North, North outline · Mask (2) (hidden on map)"));
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "hidden-mask").inputs, uploaded.inputs);
    h.context.rasters.reverse();
    h.context.rasters.splice(1, 4, {...north, label: "Mask", visible: true}, {...north, label: "Coast"},
        {...south, label: "Coast · Mask"});
    h.controller.refreshMapLayers();
    assert.deepEqual(values.querySelectorAll("option").filter(option => option.parentElement.label === "Your uploads")
        .map(option => option.textContent), ["Coast · Mask", "“Coast · Mask”"]);
    assert.deepEqual(start.source.querySelectorAll("option").filter(option => option.textContent.includes("Raster mask"))
        .map(option => option.textContent), ["Coast · Mask · Raster mask", "“Coast · Mask” · Raster mask"]);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "literal-name").inputs, uploaded.inputs);
    h.context.rasters.splice(1, 3,
        {...north, label: "Basin 1, Basin 2", visible: true}, {...north, label: "Basin 3", visible: true},
        {...south, label: "Basin 1"}, {...south, label: "Basin 2, Basin 3"});
    h.controller.refreshMapLayers();
    const basins = start.source.querySelectorAll("option").filter(option => option.textContent.includes("Raster mask"));
    assert.deepEqual(basins.map(option => option.textContent), [
        "“Basin 1, Basin 2”, Basin 3 · Mask (2) · Raster mask",
        "Basin 1, “Basin 2, Basin 3” · Mask (1) · Raster mask",
    ]);
    assert.equal(start.rasterReason.textContent, "Mask (2) · 2 on map · 2 visible · “Basin 1, Basin 2”, Basin 3");
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "basin-mask").inputs, uploaded.inputs);
    h.controller.state.invocation = {model: downstreamModel, inputs: uploaded.inputs, parameters: uploaded.parameters, label: uploaded.label};
    await h.controller.duplicateRun();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "b".repeat(32)).inputs, uploaded.inputs);
    h.controller.editInput("start", {maskRaster: h.context.rasters.at(-1)});
    h.controller.editInput("people", {raster: upload});
    const body = captureModelSubmission(h.controller.state.draft, "a".repeat(32));
    assert.deepEqual(body.inputs.start, {kind: "raster", source: {collectionId: raster.collectionId, itemId: "start"}});
    assert.deepEqual(body.inputs.people, {kind: "uploadedRaster", uploadId: upload.uploadId});
    assert.equal(h.view.setup.inputs.start.maskGroup.hidden, false); assert.equal(h.view.setup.inputs.start.vectorGroup.hidden, true);
    assert.match(h.view.setup.inputs.start.maskHint.textContent, /valid cells greater than zero/);
    h.context.area = {kind: "selectedArea", selectedBounds: {west: 0, east: 1, south: 0, north: 1}}; h.controller.refreshMapArea();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "b".repeat(32)).inputs, body.inputs);
    Object.assign(h.context.rasters.at(-1), {available: false, analysisRestriction: "Access key required for analysis"});
    h.controller.refreshMapLayers();
    assert.match(h.view.setup.inputs.start.rasterReason.textContent, /Access key required/);
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "restricted-mask"), /Access key required/);
    h.context.rasters.pop(); h.controller.refreshMapLayers();
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "c".repeat(32)), /Choose a raster/);
});

test("map refresh does not guess or replace the user's mask and values choices", async () => {
    const h = fixture(); await settle();
    h.context.rasters.push({...raster, itemId: "another-value", visible: false});
    h.context.vectors.push({...selection, key: "view:another-mask", itemId: "another-mask"});
    h.controller.refreshMapLayers();
    assert.equal(h.controller.state.draft.inputs.people.raster, null);
    assert.equal(h.controller.state.draft.inputs.start.area, null);
    await chooseInputs(h);
    h.controller.refreshMapLayers();
    assert.equal(h.controller.state.draft.inputs.people.raster.itemId, raster.itemId);
    assert.equal(h.controller.state.draft.inputs.start.area.selection.itemId, "starting-areas");
    h.controller.editInput("people", {raster: null}); h.controller.refreshMapLayers();
    assert.equal(h.controller.state.draft.inputs.people.raster, null);
});

test("duplicate preserves mask, values and formula without a hydrology check or new run", async () => {
    for (const uploaded of [false, true]) {
        const h = fixture();
        if (uploaded) {
            const source = {uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", layerName: "starting_areas", filter: selection.filter};
            h.context.vectors = [{...source, geometryKind: "polygon", key: "view:starting-areas", label: "My starting areas"}];
            h.controller.prepareVector = async () => ({selection: source, matched: 1, total: 3});
            h.controller.refreshMapLayers();
        }
        await chooseInputs(h); await h.controller.submit();
        await h.controller.duplicateRun();
        const draft = h.controller.state.draft;
        assert.deepEqual(captureModelSubmission(draft, "c".repeat(32)).inputs, h.requests[0].inputs);
        assert.equal(h.requests[0].inputs.start.selection.uploadId, h.context.vectors[0].uploadId);
        assert.equal(h.requests.length, 1);
        assert.equal(h.view.setup.inputs.start.source.value, "captured");
        assert.match(h.view.setup.inputs.start.areaDescription.textContent, /BASIN equals/);
        assert.equal(h.view.setup.run.disabled, false);
        assert.equal(h.controller.state.error, "");
    }
});

test("parameters keep optional cutoff blank and reject invalid distance values", async () => {
    const h = fixture(); await chooseInputs(h);
    assert.equal(h.view.setup.parameters.cutoff.value, "");
    assert.equal(h.view.setup.parameters.cutoff.required, false);
    for (const parameters of [{buffer: -1}, {buffer: null}, {cutoff: 0}, {cutoff: -1}, {cutoff: Infinity}]) {
        const draft = {...h.controller.state.draft, parameters: {...h.controller.state.draft.parameters, ...parameters}};
        assert.throws(() => captureModelSubmission(draft, "x".repeat(32)), /must be|Enter a number/);
    }
    assert.equal(captureModelSubmission(h.controller.state.draft, "x".repeat(32)).parameters.cutoff, null);
});

test("a completed raster can supply the values or starting mask and either choice survives duplication", async () => {
    const h = fixture(); await settle();
    const previous = job({status: "ready", expiresAt: "2099-01-01T00:00:00Z", artifacts: fileManifest()});
    h.context.rasters.push(runRasterLayer(previous));
    h.controller.rememberRun(previous); h.controller.refreshMapLayers();
    const source = h.controller.state.draft.sources.find(value => value.kind === "runArtifact");
    h.controller.chooseArea("start", "raster");
    h.controller.editInput("start", {maskRaster: raster});
    h.controller.editInput("people", {raster: source});
    const expected = captureModelSubmission(h.controller.state.draft, "d".repeat(32));
    assert.deepEqual(expected.inputs.people, {kind: "runArtifact", jobId: source.jobId, artifactId: source.artifactId});
    assert.deepEqual(expected.inputs.start, {kind: "raster", source: {collectionId: raster.collectionId, itemId: raster.itemId}});
    h.controller.state.invocation = {model: downstreamModel, inputs: expected.inputs, parameters: expected.parameters, label: expected.label};
    await h.controller.duplicateRun();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "e".repeat(32)).inputs, expected.inputs);
    assert.deepEqual(h.requests, []);
    const picker = h.view.setup.inputs.start.source;
    const option = Array.from(picker.querySelectorAll("option")).find(choice => choice.textContent.includes(source.label));
    assert.ok(option);
    picker.value = option.value;
    picker.dispatchEvent(new Event("change"));
    const fromResult = captureModelSubmission(h.controller.state.draft, "f".repeat(32));
    assert.deepEqual(fromResult.inputs.start, {kind: "raster", source: expected.inputs.people});
    h.controller.state.invocation = {model: downstreamModel, inputs: fromResult.inputs, parameters: fromResult.parameters, label: fromResult.label};
    await h.controller.duplicateRun();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "1".repeat(32)).inputs, fromResult.inputs);

    const step = downstreamModel.steps[0];
    h.controller.chooseModel({...downstreamModel, inputs: {start: downstreamModel.inputs.start},
        steps: [{...step, inputs: {...step.inputs, values: {value: {collectionId: raster.collectionId, itemId: raster.itemId}}}}]});
    const maskOnlyPicker = h.view.setup.inputs.start.source;
    maskOnlyPicker.value = option.value;
    maskOnlyPicker.dispatchEvent(new Event("change"));
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "2".repeat(32)).inputs, {start: fromResult.inputs.start});
});

test("saved model-configured runs need only their captured recipe and user inputs", async () => {
    const h = fixture(); await chooseInputs(h);
    const submission = captureModelSubmission(h.controller.state.draft, "g".repeat(32));
    const saved = {...submission, datasets: [], model: {...downstreamModel, definition: downstreamModel}};
    const calls = [];
    const api = new ProcessingApiClient(async url => {
        calls.push(url);
        return new Response(JSON.stringify(url.endsWith("/jobs") ? {jobs: []} : saved));
    }, null);
    assert.deepEqual(await api.readModelInvocation(job().jobId), saved);
    assert.deepEqual(calls, ["/api/processing/jobs", `/api/processing/jobs/${job().jobId}/invocation`]);
});

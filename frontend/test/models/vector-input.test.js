import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {modelVectorSources, bindModelVectorInputs} from "../../src/model-vector-sources.js";
import {describeDrawingVectorLayer} from "../../src/annotations/summary-area.js";
import {exportAnnotationGeoJSON} from "../../src/annotations/geojson.js";
import {ModelsController} from "../../src/models/controller.js";
import {ModelsView, describeModelArea} from "../../src/models/view.js";
import {ProcessingJobs} from "../../src/processing/jobs.js";
import {captureModelSubmission, createModelDraft} from "../../src/models/inputs.js";
import {getModelInputHandler, supportsModelInput} from "../../src/models/input-handlers.js";
import {validateModelResult} from "../../src/processing/model-results.js";
import {SummaryControlDocument} from "../../test-support/processing/summary-document.js";
import {model, job, clipResult, fileManifest, previewText} from "../../test-support/models/fixtures.js";

const definition = {type: "vector", label: "Observations", geometry: "polygon", fields: {
    identifier: {label: "Location identifier", kind: "scalar"}, measurement: {label: "Measured amount", kind: "numeric"},
}};
const alternateDefinition = {type: "vector", label: "Comparison regions", geometry: "polygon", fields: {
    baseline: {label: "Baseline measurement", kind: "numeric"}, comparison: {label: "Comparison measurement", kind: "numeric"},
    category: {label: "Region category", kind: "scalar"},
}};
const repeatedDefinition = {type: "vector", label: "Observations", fields: {
    identifier: {label: "Location identifier", kind: "scalar"},
}, rows: {label: "Measurements", itemLabel: "Measurement", fields: {attribute: {label: "Measured field", kind: "numeric"}},
    parameters: {method: {type: "choice", label: "Method", choices: [{value: "combined", label: "Combined amount"},
        {value: "typical", label: "Typical amount"}], default: "combined"}}}};
const predicate = {enabled: true, match: "all", rules: [{field: "region_name", operator: "eq", value: "West"}]};
const allFeatures = {enabled: false, match: "all", rules: []};
const selection = {collectionId: "vectors", itemId: "regions", assetKey: "data", layerName: "observations", filter: predicate};
const fields = [{name: "region_name", type: "str"}, {name: "measurement", type: "float"}, {name: "year", type: "int"}];
const source = {geometryKind: "polygon", key: "view-1", label: "Region observations", filter: predicate, fields, scalarFields: fields,
    numericFields: fields.slice(1), selection, allSelection: {...selection, filter: allFeatures}};

/** Declare an example recipe using the reusable input and ordinary numeric parameters.
 * @param {Object} [input=definition] Field-selector configuration.
 * @return {Object} Independent recipe using a neutral example operation.
 */
function recipeFor(input = definition) {
    return {...model, id: "configured-vector-example", title: "Configured vector example", description: "Choose a vector and its attributes.",
        inputs: {features: input}, parameters: {scale: {type: "number", label: "Scale", unit: "factor", minimum: 0, default: 1}},
        outputFiles: {vector: {label: "Configured vector", mediaType: "application/geopackage+sqlite3", multipleFiles: false}},
        outputs: {vector: {source: "calculate.vector", role: "result", presentation: "map", saveEligible: false}}};
}

/** Connect real Data tools controls to recorded Processing requests and mutable source metadata.
 * @param {Object} [recipe=recipeFor()] Installed example definition.
 * @param {Object[]} [drawings] Committed editor targets supplied by composition.
 * @return {Object} Controller, view, composed context, API and detached submitted requests.
 */
function setup(recipe = recipeFor(), drawings = []) {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc), submitted = [], saved = new Map();
    const context = {vectors: [structuredClone(source), ...modelVectorSources([], drawings.map(target => describeDrawingVectorLayer(target)))], rasters: []};
    const api = {discoverModels: async () => [recipe],
        submitModelRun: async value => { submitted.push(value); return job({model: recipe}); },
        getJob: async () => job({model: recipe}), readModelInvocation: async () => ({model: {...recipe, definition: recipe},
            inputs: submitted.at(-1)?.inputs, parameters: {scale: 1}}), readJobStatuses: async () => ({jobs: []})};
    const clock = {setTimeout() {}, clearTimeout() {}}, jobs = new ProcessingJobs(api, clock);
    const controller = new ModelsController({api, jobs, view, clock, getContext: () => context,
        storage: {getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key)},
        bindVectorInputs: (inputs, acquired, isCurrent) => bindModelVectorInputs(inputs, {readLayer: key => {
            const target = drawings.find(value => value.key === key);
            return target && exportAnnotationGeoJSON({name: target.label, polygons: target.polygons});
        }, readBoundary: assert.fail}, collection => api.captureVectorInput(collection), acquired, isCurrent),
        prepareVector: () => { throw Error("Configured vector inputs must not preflight scan features"); },
        closeVectorFilter() {}, onOpen() {}, onClose() {}, newId: () => "d".repeat(32)});
    controller.chooseModel(recipe);
    return {controller, doc, view, context, submitted, api};
}

/** Apply a browser selection through its actual input event.
 * @param {HTMLSelectElement} control Retained selection control.
 * @param {string} value User-selected option.
 * @return {void}
 */
function choose(control, value) { control.value = value; control.dispatchEvent(new Event("change")); }

test("registered vector inputs use configured labels and roles in ordinary Processing submission", async t => {
    const h = setup(); t.after(() => h.controller.destroy());
    await h.controller.loadLibrary();
    assert.equal(h.controller.state.library.length, 1);
    const controls = h.view.setup.inputs.features;
    assert.equal(previewText(h.view.setup.fields.querySelector("code")), "vector_configured-vector-example_[date_time].gpkg");
    assert.equal(h.view.setup.run.disabled, true);
    assert.deepEqual(Object.keys(controls.fields), ["identifier", "measurement"]);
    assert.ok(controls.root.querySelectorAll("label").some(label => label.textContent === "Measured amount"));
    choose(controls.source, source.key);
    choose(controls.fields.identifier, "region_name");
    choose(controls.fields.measurement, "measurement");
    assert.equal(h.view.setup.run.disabled, false);
    assert.equal(controls.fields.measurement.children.some(option => option.value === "region_name"), false);
    const updated = {...predicate, rules: [{...predicate.rules[0], value: "East"}]};
    Object.assign(h.context.vectors[0], {filter: updated, selection: {...selection, filter: updated}});
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.features, {selection: {...selection, filter: updated},
        fields: {identifier: "region_name", measurement: "measurement"}});
    assert.equal(h.submitted[0].parameters.scale, 1);
    updated.rules[0].value = "North";
    assert.equal(h.submitted[0].inputs.features.selection.filter.rules[0].value, "East");
});

test("a second recipe configures three different field roles without changes to the shared controls", async t => {
    const h = setup(recipeFor(alternateDefinition)); t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.features;
    choose(controls.source, source.key);
    choose(controls.fields.baseline, "measurement");
    choose(controls.fields.comparison, "year");
    choose(controls.fields.category, "measurement");
    choose(controls.scope, "all");
    assert.equal(h.view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.features, {selection: {...selection, filter: allFeatures},
        fields: {baseline: "measurement", comparison: "year", category: "measurement"}});
    assert.deepEqual(source.selection.filter, predicate);
    const handler = getModelInputHandler(alternateDefinition);
    const state = handler.createDraft(alternateDefinition, {vectors: [source]});
    Object.assign(state, {vectorKey: source.key, fields: {baseline: "region_name", comparison: "year", category: "region_name"}});
    assert.throws(() => handler.capture(state, alternateDefinition), /Baseline measurement/);
});

test("source-only vector inputs omit field controls and capture an empty field mapping", async t => {
    for (const fieldConfig of [undefined, {}]) {
        const input = {type: "vector", label: "Clipping features", geometry: "polygon", ...(fieldConfig ? {fields: fieldConfig} : {})};
        const h = setup(recipeFor(input)); t.after(() => h.controller.destroy());
        const controls = h.view.setup.inputs.features;
        assert.deepEqual(Object.keys(controls.fields), []);
        choose(controls.source, source.key);
        assert.equal(h.view.setup.run.disabled, false);
        await h.controller.submit();
        assert.deepEqual(h.submitted[0].inputs.features, {selection, fields: {}});
    }
});

test("a tool opened from a lasso keeps its source, matching features and editable fields after the map changes", async t => {
    const recipe = recipeFor(repeatedDefinition);
    const h = setup(recipe);
    t.after(() => h.controller.destroy());
    h.api.listModelRuns = async () => ({jobs: [], nextCursor: null});
    const firstLasso = {type: "Polygon", coordinates: [[[0, 0], [2, 0], [1, 2], [0, 0]]]};
    const selected = {...selection, filter: {...predicate, lasso: firstLasso}};
    const pickedLayer = {...structuredClone(source), selection: structuredClone(selected),
        allSelection: structuredClone(selected), label: "Region observations · Lasso · 2 features", featureCounts: {matched: 2, total: 2}};

    await h.controller.openForSelection(pickedLayer);
    assert.equal(h.view.selectionSource.textContent, pickedLayer.label);
    h.view.elements["library-items"].children[0].dispatchEvent(new Event("click"));
    const controls = h.view.setup.inputs.features;
    assert.equal(controls.source.children[0].textContent, pickedLayer.label);
    assert.equal(controls.scope.disabled, true);
    assert.equal(controls.scope.parentElement.hidden, true);

    const secondLasso = {type: "Polygon", coordinates: [[[8, 8], [9, 8], [9, 9], [8, 8]]]};
    const replacement = {...selection, itemId: "east-regions", filter: {...predicate,
        rules: [{...predicate.rules[0], value: "East"}], lasso: secondLasso}};
    pickedLayer.selection.filter.lasso = secondLasso;
    h.context.vectors = [{...source, selection: replacement, filter: replacement.filter,
        scalarFields: [{name: "east_name", type: "str"}], numericFields: []}];
    h.controller.refreshMapLayers();

    assert.equal(h.controller.state.page, "setup");
    assert.deepEqual(controls.rows[0].fields.attribute.children.map(option => option.value), ["", "measurement", "year"]);
    choose(controls.fields.identifier, "region_name");
    choose(controls.rows[0].fields.attribute, "measurement");
    assert.equal(h.view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(h.submitted.map(request => request.inputs.features), [{
        selection: selected, fields: {identifier: "region_name"},
        rows: [{fields: {attribute: "measurement"}, parameters: {method: "combined"}}],
    }]);
});

test("outlet setup offers point layers for the gauge and polygons for the restoration", async t => {
    const recipe = {...recipeFor(definition), inputs: {
        area: {type: "vector", label: "Study area polygons", geometry: "polygon"},
        forest_area: {type: "optional_vector", label: "Forest scenario area", geometry: "polygon", emptyChoiceLabel: "Entire study area"},
        outlet: {type: "vector", label: "Outlet point", geometry: "point"},
    }};
    const h = setup(recipe);
    t.after(() => h.controller.destroy());
    const gauge = {...source, key: "gauge", label: "Mohembo", geometryKind: "point",
        selection: {...selection, itemId: "mohembo"}, allSelection: {...selection, itemId: "mohembo", filter: allFeatures}};
    h.context.vectors.push(gauge);
    h.controller.refreshMapLayers();
    const {area, forest_area: forest, outlet} = h.view.setup.inputs;
    assert.deepEqual(outlet.source.children.map(option => option.value), ["", gauge.key]);
    assert.equal(area.source.children.some(option => option.value === gauge.key), false);
    assert.equal(forest.source.children.some(option => option.value === gauge.key), false);
    choose(area.source, source.key);
    choose(outlet.source, gauge.key);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs, {area: {selection, fields: {}}, forest_area: null, outlet: {selection: gauge.selection, fields: {}}});
});

test("an optional polygon can use the entire study area or a narrower layer", async t => {
    const input = {type: "optional_vector", label: "Forest scenario area", geometry: "polygon", emptyChoiceLabel: "Entire study area"};
    const h = setup(recipeFor(input));
    t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.features;
    const emptyOption = controls.source.children.find(option => option.textContent === "Entire study area");
    assert.equal(controls.source.value, emptyOption.value);
    assert.equal(h.view.setup.run.disabled, false);
    assert.equal(controls.scope.disabled, true);
    choose(controls.source, source.key);
    assert.equal(controls.scope.disabled, false);
    const handler = getModelInputHandler(input);
    const state = h.controller.state.draft.inputs.features;
    assert.deepEqual(handler.capture(state, input), {selection, fields: {}});
    handler.refresh(state, input, {vectors: []});
    assert.throws(() => handler.capture(state, input), /choose another dataset/);
    choose(controls.source, emptyOption.value);
    await h.controller.submit();
    assert.equal(h.submitted[0].inputs.features, null);
    assert.equal(handler.describe(null, input, {}), "Entire study area");
});

test("layer choices follow fixed and repeated field requirements on opening and refresh", () => {
    const textOnly = {...source, key: "text-only", numericFields: [], scalarFields: fields.slice(0, 1)};
    const vectors = [source, textOnly];
    for (const [input, expected] of [
        [{type: "vector", label: "Boundary"}, vectors],
        [{...definition, fields: {group: definition.fields.identifier}}, vectors],
        [definition, [source]], [repeatedDefinition, [source]],
    ]) {
        const handler = getModelInputHandler(input);
        const state = handler.createDraft(input, {vectors});
        assert.deepEqual(state.vectors.map(layer => layer.key), expected.map(layer => layer.key));
        state.vectorKey = source.key;
        handler.refresh(state, input, {vectors: [{...textOnly, key: source.key}]});
        assert.equal(state.vectorKey, expected.length === 2 ? source.key : "");
    }
});

test("a scalar role can submit either real editor text field through an ordinary vector input", async t => {
    const drawing = {key: "drawn-sites", label: "Survey", filter: allFeatures, polygons: [
        {id: "first", name: "North", note: "Wetland", vertices: [[0, 0], [1, 0], [0, 1]]},
    ]};
    for (const attribute of ["name", "note"]) {
        const h = setup(recipeFor({...definition, fields: {identifier: definition.fields.identifier}}), [drawing]);
        t.after(() => h.controller.destroy());
        const captures = [], reference = {id: "d".repeat(32), sha256: "a".repeat(64)};
        h.api.captureVectorInput = async collection => { captures.push(collection); return reference; };
        const controls = h.view.setup.inputs.features;
        choose(controls.source, drawing.key); choose(controls.fields.identifier, attribute);
        await h.controller.submit();
        assert.deepEqual(h.submitted[0].inputs.features, {selection: {kind: "capturedVector", reference, layerName: "features", filter: allFeatures}, fields: {identifier: attribute}});
        assert.deepEqual(captures[0].features[0].properties, {name: "North", note: "Wetland"});
        assert.equal(captures[0].features[0].id, "first");
        const readInvocation = h.api.readModelInvocation;
        h.api.readModelInvocation = async () => ({...await readInvocation(), vectorInputNames: {[reference.id]: "Survey"}});
        await h.controller.showRun(job().jobId);
        assert.ok(h.view.run.inputs.querySelectorAll("dd").some(row => row.textContent.startsWith("Survey ·")));
    }
});

test("shared drawing intersections bind once across local and file inputs and reopen without the editor", async () => {
    const revision = {drawingLayerId: crypto.randomUUID(), revision: 1, featureIds: Array.from({length: 450}, () => crypto.randomUUID())};
    const filter = {enabled: true, match: "all", rules: [{operator: "intersects", layerId: crypto.randomUUID(),
        source: {kind: "drawing", polygonArea: revision, filter: predicate}}]};
    const staged = {id: "e".repeat(32), sha256: "f".repeat(64)};
    filter.rules.push({operator: "intersects", layerId: crypto.randomUUID(), source: {kind: "drawing", polygonArea: staged}});
    const inputs = structuredClone({first: {selection: {kind: "localVector", key: "fields", filter}}, second: {selection: {...selection, filter}}});
    const documents = [], released = [];
    const capture = async document => {
        documents.push(document);
        return {id: String(documents.length).repeat(32), sha256: "a".repeat(64)};
    };
    const geometry = {type: "Polygon", coordinates: [[[0,0], [1,0], [0,1], [0,0]]]};
    const boundary = {polygons: [geometry]};
    await bindModelVectorInputs(inputs, {readLayer: () => ({type: "FeatureCollection", features: []}),
        readStagedBoundary: ref => { assert.deepEqual(ref, staged); return structuredClone(boundary); },
        readBoundary: async saved => { assert.deepEqual(saved, revision); return structuredClone(boundary); }},
        capture, id => released.push(id), () => true);
    assert.equal(documents.length, 3);
    assert.equal(released.length, 3);
    const deviceReference = inputs.first.selection.filter.rules[1].source.polygonArea;
    assert.notEqual(deviceReference.id, staged.id, "a pending run owns the device boundary after map staging is discarded");
    assert.deepEqual(deviceReference, inputs.second.selection.filter.rules[1].source.polygonArea);
    assert.deepEqual(documents[2], boundary);
    assert.deepEqual(documents[1], boundary, "retry owns the original polygons after a revision change");
    assert.ok(JSON.stringify(inputs).length < 16384);
    const bound = inputs.first.selection.filter.rules[0].source;
    assert.equal(bound.kind, "drawing");
    assert.deepEqual(bound.filter, predicate);
    assert.deepEqual(bound.polygonArea, inputs.second.selection.filter.rules[0].source.polygonArea);
    assert.deepEqual(Object.keys(bound.polygonArea).sort(), ["id", "sha256"]);
    await bindModelVectorInputs(inputs, {readLayer: assert.fail, readBoundary: assert.fail}, assert.fail, assert.fail, () => true);
});

test("multiple configured vector inputs retain independent source, field and filter choices", () => {
    const recipe = recipeFor(); recipe.inputs.reference = alternateDefinition;
    const draft = createModelDraft(recipe, {vectors: [source]}, "draft");
    Object.assign(draft.inputs.features, {vectorKey: source.key, fields: {identifier: "region_name", measurement: "measurement"}});
    Object.assign(draft.inputs.reference, {vectorKey: source.key, featureScope: "all",
        fields: {baseline: "year", comparison: "measurement", category: "region_name"}});
    const captured = captureModelSubmission(draft, "d".repeat(32));
    assert.deepEqual(captured.inputs.features.selection.filter, predicate);
    assert.deepEqual(captured.inputs.reference.selection.filter, allFeatures);
    assert.equal(captured.inputs.features.fields.measurement, "measurement");
    assert.equal(captured.inputs.reference.fields.baseline, "year");
});

test("removing the chosen source clears its live choices and never selects a replacement", t => {
    const h = setup(); t.after(() => h.controller.destroy());
    h.controller.editInput("features", {vectorKey: source.key, fields: {identifier: "region_name", measurement: "measurement"}});
    h.context.vectors = [{...source, key: "replacement"}]; h.controller.refreshMapLayers();
    const state = h.controller.state.draft.inputs.features;
    assert.equal(state.vectorKey, "");
    assert.deepEqual(state.fields, {identifier: "", measurement: ""});
    assert.equal(h.view.setup.run.disabled, true);
    assert.match(h.view.setup.inputs.features.status.textContent, /Add the vector dataset/);
});

test("a source that loses a required numeric field disappears from the layer picker", t => {
    const h = setup(); t.after(() => h.controller.destroy());
    h.context.vectors[0].numericFields = [];
    h.controller.refreshMapLayers();
    assert.equal(h.view.setup.inputs.features.source.children.some(option => option.value === source.key), false);
    assert.equal(h.view.setup.run.disabled, true);
});

test("duplicated runs preserve captured upload identity and configured roles after map changes", async t => {
    const h = setup(); t.after(() => h.controller.destroy());
    const uploaded = {uploadId: "11111111-1111-4111-8111-111111111111", layerName: "original", filter: predicate};
    const input = {selection: uploaded, fields: {identifier: "region_name", measurement: "measurement"}};
    h.controller.state.library = [recipeFor()];
    h.controller.state.invocation = {model: recipeFor(), label: "Repeated analysis", parameters: {scale: 2}, inputs: {features: input}};
    await h.controller.duplicateRun();
    h.context.vectors = []; h.controller.refreshMapLayers();
    const controls = h.view.setup.inputs.features;
    assert.equal(controls.source.children[0].textContent, "Layer and filter from original run");
    assert.equal(controls.source.required, false, "The captured selection must pass native form validation without a live layer key");
    assert.equal(controls.scope.disabled, true);
    assert.equal(controls.fields.measurement.value, "measurement");
    assert.equal(h.view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.features, input);
    input.fields.measurement = "year";
    assert.equal(h.submitted[0].inputs.features.fields.measurement, "measurement");
});

test("saved input descriptions use recipe labels instead of operation-specific wording", () => {
    const handler = getModelInputHandler(alternateDefinition);
    assert.equal(handler.describe({selection, fields: {baseline: "year", comparison: "measurement", category: "region_name"}},
        alternateDefinition, {describeFilter: () => "West regions"}),
    "observations · Baseline measurement: year · Comparison measurement: measurement · Region category: region_name · West regions");
    const first = {kind: "capturedVector", reference: {id: "first"}, layerName: "features", filter: allFeatures};
    const second = {...first, reference: {id: "second"}};
    const vectorInputNames = {first: "Stream buffers", second: "Trial orchard"};
    assert.equal(handler.describe({selection: first, fields: {}}, {type: "vector"},
        {describeFilter: () => "All features", vectorInputNames}), "Stream buffers · All features");
    assert.match(describeModelArea({kind: "catalogSelection", selection: second}, vectorInputNames), /^Trial orchard ·/);
    const crosses = source => ({...allFeatures, enabled: true, rules: [{operator: "intersects", layerId: "view", source}]});
    for (const boundary of [first, {kind: "drawing", polygonArea: first.reference}]) {
        const area = {kind: "catalogSelection", selection: {...second, filter: crosses(boundary)}};
        assert.equal(describeModelArea(area, vectorInputNames), "Trial orchard · Intersects Stream buffers");
    }
    const defaultFilter = {rules: [{field: "note", operator: "present"}, ...crosses(first).rules]};
    assert.equal(describeModelArea({kind: "catalogSelection", selection: {...second, filter: defaultFilter}}, vectorInputNames),
        "Trial orchard · note is not missing AND Intersects Stream buffers");
    const unnamed = {kind: "catalogSelection", selection: {...second, filter: crosses({kind: "drawing", polygonArea: null})}};
    assert.equal(describeModelArea(unnamed, vectorInputNames), "Trial orchard · Intersects polygon layer");
    const group = {kind: "polygonGroup", name: "Survey", members: [first, second].map(selection => ({selection, label: "features"}))};
    assert.match(describeModelArea(group, vectorInputNames), /Stream buffers, Trial orchard/);
});

test("repeated vector cards keep independent controls, accessible numbering and focus through adding and removing", async t => {
    const h = setup(recipeFor(repeatedDefinition)); t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.features;
    assert.equal(controls.rows.length, 1);
    assert.equal(controls.add.textContent, "Add measurement");
    assert.equal(controls.add.type, "button");
    assert.equal(controls.add.disabled, true);
    assert.equal(controls.rows[0].legend.textContent, "Measurement 1");
    assert.equal(controls.rows[0].remove.disabled, true);
    assert.equal(controls.rows[0].parameters.method.value, "combined");
    assert.deepEqual(controls.rows[0].parameters.method.children.map(option => option.value), ["combined", "typical"]);
    choose(controls.source, source.key);
    choose(controls.fields.identifier, "region_name");
    choose(controls.rows[0].fields.attribute, "measurement");
    assert.equal(controls.rows[0].fields.attribute.children.some(option => option.value === "region_name"), false);
    assert.equal(h.view.setup.run.disabled, false);
    const first = controls.rows[0];
    controls.add.dispatchEvent(new Event("click"));
    assert.equal(h.doc.activeElement, controls.rows[1].fields.attribute);
    assert.equal(h.view.setup.run.disabled, true);
    choose(controls.rows[1].fields.attribute, "year");
    choose(controls.rows[1].parameters.method, "typical");
    controls.add.dispatchEvent(new Event("click"));
    const last = controls.rows[2];
    choose(last.fields.attribute, "measurement");
    assert.equal(last.parameters.method.value, "combined", "Each new row uses its own configured defaults");
    assert.equal(last.remove.getAttribute("aria-label"), "Remove measurement 3");
    controls.rows[1].remove.dispatchEvent(new Event("click"));
    assert.equal(controls.rows[0], first);
    assert.equal(controls.rows[1], last);
    assert.equal(h.doc.activeElement, last.fields.attribute);
    assert.equal(last.legend.textContent, "Measurement 2");
    assert.equal(last.remove.getAttribute("aria-label"), "Remove measurement 2");
    assert.notEqual(first.fields.attribute.id, last.fields.attribute.id);
    choose(last.parameters.method, "typical");
    assert.equal(first.parameters.method.value, "combined");
    const changedFilter = {...predicate, rules: [{...predicate.rules[0], value: "East"}]};
    h.context.vectors[0].selection.filter = changedFilter;
    await h.controller.submit();
    assert.equal(h.submitted.length, 1);
    assert.deepEqual(h.submitted[0].inputs.features, {selection: {...selection, filter: changedFilter},
        fields: {identifier: "region_name"}, rows: [
            {fields: {attribute: "measurement"}, parameters: {method: "combined"}},
            {fields: {attribute: "measurement"}, parameters: {method: "typical"}},
        ]});
});

test("a different row configuration supports scalar fields, multiple roles and string choice values", async t => {
    const input = {type: "vector", label: "Comparison data", rows: {label: "Comparisons", itemLabel: "Comparison", fields: {
        category: {label: "Category attribute", kind: "scalar"}, reference: {label: "Reference attribute", kind: "numeric"},
    }, parameters: {precision: {type: "choice", label: "Precision", choices: [{value: "2", label: "Two places"},
        {value: "0", label: "Whole values"}], default: "2"}}}};
    const h = setup(recipeFor(input)); t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.features, row = controls.rows[0];
    assert.equal(controls.add.textContent, "Add comparison");
    assert.equal(row.parameters.precision.value, "2");
    choose(controls.source, source.key);
    choose(row.fields.category, "region_name"); choose(row.fields.reference, "year");
    choose(row.parameters.precision, "0");
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.features, {selection, fields: {}, rows: [
        {fields: {category: "region_name", reference: "year"}, parameters: {precision: "0"}},
    ]});
});

test("repeated row capture rejects incomplete fields and choices without imposing a row limit", async t => {
    const handler = getModelInputHandler(repeatedDefinition), state = handler.createDraft(repeatedDefinition, {vectors: [source]});
    Object.assign(state, {vectorKey: source.key, fields: {identifier: "region_name"}});
    assert.throws(() => handler.capture(state, repeatedDefinition), /Measurement 1: Measured field/);
    state.rows[0].fields.attribute = "region_name";
    assert.throws(() => handler.capture(state, repeatedDefinition), /available field for Measurement 1/);
    state.rows[0].fields.attribute = "measurement";
    for (const value of [undefined, null, "", "unknown", 2, false, {}, []]) {
        state.rows[0].parameters.method = value;
        assert.throws(() => handler.capture(state, repeatedDefinition), /option for Measurement 1: Method/);
    }
    state.rows = [];
    assert.throws(() => handler.capture(state, repeatedDefinition), /Add at least one measurement/);
    state.rows = Array.from({length: 1024}, (_, index) => ({fields: {attribute: index % 2 ? "year" : "measurement"}, parameters: {method: "combined"}}));
    const captured = handler.capture(state, repeatedDefinition);
    assert.equal(captured.rows.length, 1024);
    assert.deepEqual(captured.rows.at(-1), {fields: {attribute: "year"}, parameters: {method: "combined"}});
    state.rows[0].parameters.method = "typical";
    assert.equal(captured.rows[0].parameters.method, "combined");
    const h = setup(recipeFor(repeatedDefinition)); t.after(() => h.controller.destroy());
    // Submit the whole synthetic draft without building 1,024 sets of form controls.
    t.mock.method(h.view.setup.inputs.features, "render", () => true);
    Object.assign(h.controller.state.draft.inputs.features, state);
    await h.controller.submit();
    assert.equal(h.submitted.length, 1, h.controller.state.error);
    assert.equal(h.submitted[0].inputs.features.rows.length, 1024);
    assert.deepEqual(h.submitted[0].inputs.features.rows, state.rows);
});

test("changing or losing the source clears every field while preserving row count and settings", t => {
    const h = setup(recipeFor(repeatedDefinition)); t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.features;
    h.context.vectors.push({...source, key: "other", label: "Other observations"}); h.controller.refreshMapLayers();
    choose(controls.source, source.key); choose(controls.fields.identifier, "region_name");
    choose(controls.rows[0].fields.attribute, "measurement"); choose(controls.rows[0].parameters.method, "typical");
    controls.add.dispatchEvent(new Event("click")); choose(controls.rows[1].fields.attribute, "year");
    const expectedRows = [{fields: {attribute: ""}, parameters: {method: "typical"}},
        {fields: {attribute: ""}, parameters: {method: "combined"}}];
    choose(controls.source, "other");
    assert.deepEqual(h.controller.state.draft.inputs.features.rows, expectedRows);
    assert.equal(controls.fields.identifier.value, ""); assert.equal(h.view.setup.run.disabled, true);
    choose(controls.fields.identifier, "region_name"); choose(controls.rows[0].fields.attribute, "year");
    choose(controls.rows[1].fields.attribute, "measurement");
    h.context.vectors = [source]; h.controller.refreshMapLayers();
    assert.equal(controls.source.value, "");
    assert.deepEqual(h.controller.state.draft.inputs.features.rows, expectedRows);
    assert.equal(controls.fields.identifier.value, ""); assert.equal(h.view.setup.run.disabled, true);
    assert.match(controls.status.textContent, /Add the vector dataset/);
    controls.rows[0].remove.dispatchEvent(new Event("click"));
    assert.equal(h.doc.activeElement, controls.source);
    assert.equal(controls.rows[0].remove.disabled, true);
});

test("duplicated repeated inputs restore all rows and saved labels without a live source", async t => {
    const recipe = recipeFor(repeatedDefinition), h = setup(recipe); t.after(() => h.controller.destroy());
    const input = {selection, fields: {identifier: "region_name"}, rows: [
        {fields: {attribute: "measurement"}, parameters: {method: "typical"}},
        {fields: {attribute: "year"}, parameters: {method: "combined"}},
    ]};
    h.controller.state.library = [recipe];
    h.controller.state.invocation = {model: recipe, label: "Repeated measurements", parameters: {scale: 2}, inputs: {features: input}};
    h.context.vectors = [];
    await h.controller.duplicateRun();
    const controls = h.view.setup.inputs.features;
    assert.equal(controls.source.required, false); assert.equal(controls.scope.disabled, true);
    assert.equal(h.submitted.length, 0); assert.equal(h.view.setup.run.disabled, false);
    assert.deepEqual(controls.rows.map(row => row.parameters.method.value), ["typical", "combined"]);
    assert.deepEqual(controls.rows[0].fields.attribute.children.map(option => option.value), ["", "measurement", "year"]);
    controls.add.dispatchEvent(new Event("click"));
    choose(controls.rows[2].fields.attribute, "measurement");
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.features.rows, [...input.rows, {fields: {attribute: "measurement"}, parameters: {method: "combined"}}]);
    assert.deepEqual(h.submitted[0].inputs.features.selection, selection);
    assert.equal(getModelInputHandler(repeatedDefinition).describe(input, repeatedDefinition, {describeFilter: () => "West regions"}),
        "observations · Location identifier: region_name · Measurement 1: Measured field: measurement, Method: Typical amount · Measurement 2: Measured field: year, Method: Combined amount · West regions");
    input.rows[0].parameters.method = "combined";
    assert.equal(h.submitted[0].inputs.features.rows[0].parameters.method, "typical");
});

test("input registration is the only vector-type dispatch in the shared Models lifecycle", () => {
    assert.equal(supportsModelInput({type: "vector"}), true);
    assert.equal(supportsModelInput({type: "summary_area"}), true);
    assert.equal(supportsModelInput({type: "unregistered-input"}), false);
    for (const name of ["controller.js", "inputs.js", "view.js"]) {
        const sourceText = readFileSync(new URL(`../../src/models/${name}`, import.meta.url), "utf8");
        assert.doesNotMatch(sourceText, /(?:input|definition)\.type\s*===\s*["']vector["']/);
        assert.doesNotMatch(sourceText, /vector_summary|VectorSummary|groupField|valueField/);
        assert.match(sourceText, /getModelInputHandler/);
    }
});

test("generic vector results support preferred numeric styling and ordinary file actions", () => {
    const result = {...clipResult, name: "vector", label: "Processed features", kind: "vector", mediaType: "application/geopackage+sqlite3",
        layerName: "output", featureCount: 2, defaultNumericField: "measurement"};
    validateModelResult(result);
    validateModelResult({...result, defaultNumericField: undefined});
    assert.throws(() => validateModelResult({...result, featureCount: -1}), /invalid vector/);
    assert.throws(() => validateModelResult({...result, defaultNumericField: ""}), /invalid vector/);
    const doc = new SummaryControlDocument(), view = new ModelsView(doc), artifacts = fileManifest();
    Object.assign(artifacts.files[0], {name: "vector", label: "Processed features", mediaType: result.mediaType, filename: "processed.gpkg"});
    const recipe = recipeFor(), run = job({status: "ready", model: recipe, result, artifacts, expiresAt: artifacts.expiresAt});
    view.bind(new Proxy({}, {get: () => () => {}}));
    view.render({page: "run", library: [recipe], runs: [run], selectedRun: run.jobId, error: "", query: "",
        outputPreviews: {[artifacts.files[0].artifactId]: {canShow: true}}});
    const text = view.run.result.children[0].children.map(node => node.textContent).join(" ");
    assert.match(text, /2 features/);
    assert.doesNotMatch(text, /Total field/);
    assert.ok(view.elements.run.querySelectorAll("a").some(link => link.textContent === "Download"));
    assert.equal(view.run.fileActions[0].button.hidden, false);
});

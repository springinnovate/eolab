import test from "node:test";
import assert from "node:assert/strict";
import { bindModelVectorInputs, modelVectorSources } from "../../src/model-vector-sources.js";
import { describeDrawingVectorLayer } from "../../src/annotations/summary-area.js";
import { exportAnnotationGeoJSON } from "../../src/annotations/geojson.js";
import { ModelsController } from "../../src/models/controller.js";
import { regionalVariables, regionalYears, resolveRegionalVariables } from "../../src/models/habitat-catalog.js";
import { ModelsView } from "../../src/models/view.js";
import { captureModelSubmission, createModelDraft, modelSourceKey } from "../../src/models/inputs.js";
import { ProcessingRequestError } from "../../src/processing/api.js";
import { SummaryControlDocument } from "../../test-support/processing/summary-document.js";
import { model, selection, job, fileManifest, runRasterLayer, clipResult, previewText } from "../../test-support/models/fixtures.js";

const habitat = {...model, id: "habitat-condition", title: "Ecosystem Condition",
    description: "Fit expected habitat responses from reference sites and map their similarity.", parameters: {
        family: {type: "choice", label: "Response model family", default: "ridge", choices: [
            {value: "ridge", label: "Ridge"}, {value: "lasso", label: "Lasso"},
            {value: "random_forest", label: "Random forest"}, {value: "xgboost", label: "XGBoost"},
        ]},
    }, inputs: {
    stack: {type: "habitat_stack", label: "Predictors and observed responses"},
    area: {type: "summary_area", label: "Analysis area"},
    references: {type: "habitat_references", label: "Reference sites"},
    habitat_mask: {type: "optional_raster", label: "Habitat assessment mask"},
    preparation: {type: "raster_preparation", label: "Raster preparation"},
}, steps: [{id: "calculate", operation: "habitat.condition.v1", inputs: {
    stack: {input: "stack"}, area: {input: "area"}, references: {input: "references"}, habitat_mask: {input: "habitat_mask"},
    preparation: {input: "preparation"}, settings: {value: {output_grid: {crs: "EPSG:6933", pixel_size: [500, 500], origin: [0, 0]},
    fold_count: 5, sampling_block_size_meters: 25000, validation_block_size_meters: 50000,
    minimum_predictor_coverage: 0.8, maximum_row_missing_fraction: 0.2, spline_knot_count: 6,
    minimum_response_coverage: 0.5, ridge_alpha: 1, samples_per_class_per_block: 100,
    random_seed: 42, tile_size_pixels: 128, tile_origin: [0, 0], window_size_pixels: 256, covariance_shrinkage: 0.1,
}}}, parameters: {family: {parameter: "family"}}}], outputFiles: {
    reference_similarity: {label: "Reference similarity", mediaType: "image/tiff", multipleFiles: false},
    observed_minus_expected: {label: "Observed minus expected", mediaType: "image/tiff", multipleFiles: true},
    diagnostics: {label: "Response diagnostics", mediaType: "application/zip", multipleFiles: false},
}, outputs: {
    observed_minus_expected: {type: "raster", source: "calculate.observed_minus_expected", role: "result", presentation: "map", saveEligible: true},
    reference_similarity: {type: "raster", label: "Reference similarity", source: "calculate.reference_similarity", role: "result", presentation: "map", saveEligible: true},
    diagnostics: {type: "raster", label: "Response diagnostics", source: "calculate.diagnostics", role: "intermediate", presentation: "download", saveEligible: false},
}};

/** Flush selection and view callbacks after a user action.
 * @return {Promise<void>} Resolves after pending promise reactions.
 */
const settle = () => new Promise(resolve => setImmediate(resolve));

const years = [2015, 2016, 2017, 2018, 2019];
const annual = Object.fromEntries(years.map(year => [year, String(year)]));
const growingSeason = Object.fromEntries(years.map(year => [year, `${year} growing season`]));
const rainfallWindow = Object.fromEntries(years.map(year => [year, `${year - 9}–${year} rainfall variability`]));

const earthEngineOptions = {interpolation: {era5_daily: "bilinear", modis_phenology: "nearest", landsat_ndvi: "nearest"}, defaultYear: 2018, minimumYear: 2015, maximumYear: 2019,
    grid: {crs: "EPSG:6933", pixelSize: [500, 500], origin: [0, 0], unit: "metre", approximate: false}, datasets: [
        {id: "era5_daily", label: "ERA5 daily aggregates", url: "https://developers.google.com/earth-engine/datasets/catalog/ECMWF_ERA5_DAILY", roles: ["predictor"],
            inputsByRole: {predictor: [
                {id: "d20", interpolationSource: "era5_daily", variable: "Annual precipitation", bands: ["total_precipitation"], categorical: false, periods: annual},
                {id: "d25", variable: "Growing season climate", bands: ["mean_2m_air_temperature", "total_precipitation"], categorical: false, periods: growingSeason},
                {id: "d26", variable: "Rainfall variability", bands: ["total_precipitation"], categorical: false, periods: rainfallWindow},
            ]}},
        {id: "modis_phenology", label: "MODIS phenology", url: "https://developers.google.com/earth-engine/datasets/catalog/MODIS_061_MCD12Q2", roles: ["predictor", "response"],
            inputsByRole: {predictor: [{id: "d25", variable: "Growing season climate", bands: ["Greenup_1", "Senescence_1"], categorical: false, periods: annual}],
                response: [{id: "d04", variable: "Growing cycles", bands: ["NumCycles"], categorical: false, periods: annual}]}},
        {id: "landsat_ndvi", label: "Landsat NDVI", url: "https://developers.google.com/earth-engine/datasets/catalog/LANDSAT_COMPOSITES_C02_T1_L2_8DAY_NDVI", roles: ["response"],
            inputsByRole: {response: ["NDVI 95th percentile", "NDVI median"].map((variable, index) => ({id: ["d02", "d03"][index], variable, interpolationSource: "landsat_ndvi", bands: ["NDVI"], categorical: false, periods: annual}))}},
        {id: "srtm_landforms", label: "SRTM landforms", url: "https://developers.google.com/earth-engine/datasets/catalog/CSP_ERGo_1_0_Global_SRTM_landforms", roles: ["predictor"],
            inputsByRole: {predictor: [{id: "d35", variable: "Landform class", bands: ["constant"], categorical: true,
                periods: Object.fromEntries(years.map(year => [year, "Fixed map for every assessment year"]))}]}},
    ]};

/** Existing Catalog selections used for preparation, independent of Map layers.
 * @type {Object[]}
 */
const preparationSelections = [structuredClone(selection), {...structuredClone(selection),
    filter: {...selection.filter, rules: [{...selection.filter.rules[0], value: "South"}]}}];

/** Choose a preparation descriptor through the rendered control and await coverage.
 * @param {Object} harness Models controller/view fixture.
 * @param {number|null} [index=0] Local option index; null clears the selection.
 * @return {Promise<void>} Completion after current coverage is rendered.
 */
async function choosePreparationSelection(harness, index = 0) {
    edit(harness.view.setup.inputs.area.preparationSelection.source, index === null ? "" : String(index));
    await settle();
}

/** Change a rendered form field through its actual event handler.
 * @param {HTMLElement} control Rendered input or select.
 * @param {string} value User-entered value.
 * @param {string} [event="change"] Event consumed by this control.
 * @return {void}
 */
function edit(control, value, event = "change") {
    control.value = value; control.dispatchEvent(new Event(event));
}

/** Change a setup checkbox through its actual event handler.
 * @param {HTMLInputElement} checkbox Rendered checkbox.
 * @param {boolean} checked Requested checked state.
 * @return {void}
 */
function setCheckbox(checkbox, checked) {
    checkbox.checked = checked; checkbox.dispatchEvent(new Event("change"));
}

/** Open Habitat setup with real Models components and explicit API boundaries.
 * @param {Object} [contextOverrides={}] Map choices to replace in the starting context.
 * @param {import("../../src/models/model-setup.js").ModelSetupDependencies["addAreaToMap"]} [addAreaToMap] Show the selected Catalog polygons as a retained map layer.
 * @param {Function} [findCatalogRasters] Descriptor lookup for deployments using regional inputs.
 * @return {Promise<Object>} Controller, view, source choices and captured API requests.
 */
async function fixture(contextOverrides = {}, addAreaToMap = async () => {}, findCatalogRasters) {
    const requests = [], filters = [], values = new Map();
    const uploads = [], released = [], shownFiles = [];
    const context = {
        rasters: ["Environment", "Habitat class", "Productivity", "Reference mask", "Assessment mask"].map((label, index) =>
            ({collectionId: "eolab-mounted-geotiffs", itemId: `geotiff-${index.toString(16).padStart(24, "0")}`, label, visible: false})),
        vectors: [{...selection, key: "view:basins", label: "Catalog basins", originLabels: {group: "Map layers", label: "Catalog"}, fields: [{name: "BASIN", type: "str"}]},
            {key: "view:sites", originLabels: {group: "Your uploads", label: "Uploaded by you"}, uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", layerName: "reference_sites", label: "Uploaded sites",
                filter: structuredClone(selection.filter), fields: [{name: "BASIN", type: "str"}]}],
        area: {kind: "selectedArea", selectedBounds: {west: 0, south: 0, east: 1, north: 1}},
        ...contextOverrides,
    };
    const api = {discoverModels: async () => [model, habitat], listModelRuns: async () => ({jobs: [], nextCursor: null}),
        getHabitatEarthEngineOptions: async () => structuredClone(earthEngineOptions),
        getCatalogItem: async source => ({collection: source.collectionId, id: source.itemId, properties: {title: "Watersheds"}}),
        getHabitatPreparationSelections: async () => ({selections: structuredClone(preparationSelections)}),
        getHabitatPreparationCoverage: async (_selection, year) => ({year, requiredTiles: 4, cachedTiles: 4, missingTiles: 0}),
        captureVectorInput: async collection => {
            const reference = {id: String(uploads.length + 1).padStart(32, "0"), sha256: "a".repeat(64)};
            uploads.push({collection, reference}); return reference;
        },
        discardVectorInput: async id => { released.push(id); },
        submitModelRun: async request => { requests.push(request); return job({model: habitat}); },
        getJob: async () => job({model: habitat}),
        readModelInvocation: async () => ({...requests[0], model: {...habitat, definition: habitat}})};
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const jobs = {subscribe: () => () => {}, tracked: new Set(), schedule() {}, accept() {}};
    let id = 0;
    const controller = new ModelsController({api, jobs, view, findCatalogRasters, showOutput: async (_job, file) => { shownFiles.push(file.artifactId); }, getContext: () => ({...context,
        vectors: [...context.vectors.map(value => ({geometryKind: "polygon", ...value})),
            ...modelVectorSources([], (context.drawings ?? []).map(target => describeDrawingVectorLayer(target)))]}), addAreaToMap,
        bindVectorInputs: (inputs, acquired, isCurrent) => bindModelVectorInputs(inputs, {readLayer: key => {
            const target = context.drawings?.find(value => value.key === key);
            return target && exportAnnotationGeoJSON({name: target.label, polygons: target.polygons});
        }, readBoundary: assert.fail}, collection => api.captureVectorInput(collection), acquired, isCurrent),
        getCatalogItem: (source, signal) => api.getCatalogItem(source, signal),
        prepareVector: async source => ({selection: source.uploadId
            ? {uploadId: source.uploadId, layerName: source.layerName, filter: source.filter}
            : {...selection, filter: source.filter}, matched: source.filter.rules[0].value === "North" ? 3 : 1, total: 8}),
        editVectorFilter: request => { filters.push(request); }, closeVectorFilter: () => filters.at(-1)?.close(),
        applyMapFilter: async (source, area) => {
            context.vectors.find(value => value.key === source.key).filter = area.selection.filter;
            controller.refreshMapLayers(); return area.selection.filter;
        }, onOpen: () => {}, onClose: () => {},
        storage: {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)},
        newId: () => String(++id).padStart(32, "0")});
    await controller.loadLibrary();
    assert.deepEqual(controller.state.library.map(recipe => recipe.id), [model.id, habitat.id]);
    controller.setActive(true); controller.chooseModel(habitat);
    await settle();
    return {controller, view, doc, context, api, jobs, requests, filters, uploads, released, shownFiles};
}

/** Select a vector and review the named input's filter using the composed editor.
 * @param {Object} harness Actual Models controller and view fixture.
 * @param {string} name Recipe input receiving this independent selection.
 * @param {Object} source Catalog or uploaded vector offered by the map.
 * @param {string} basin Attribute value to select.
 * @return {Promise<void>} Resolves after the filter is applied.
 */
async function chooseVector(harness, name, source, basin) {
    const controls = harness.view.setup.inputs[name];
    edit(controls.source, `vector:${source.key}`); await settle();
    controls.editFilter.dispatchEvent(new Event("click")); await settle();
    const action = harness.filters.at(-1), filter = structuredClone(selection.filter);
    assert.equal(action.host, controls.filterHost);
    filter.rules[0].value = basin; await action.apply(filter); action.complete();
}

/** Fill the predictor/response lists through their rendered controls.
 * @param {Object} harness Actual Models controller and view fixture.
 * @return {void}
 */
function chooseStack(harness) {
    const controls = harness.view.setup.inputs.stack;
    edit(controls.source, "manual");
    edit(controls.predictors[0].name, "environment", "input");
    edit(controls.predictors[0].source, modelSourceKey(harness.context.rasters[0]));
    controls.addPredictor.dispatchEvent(new Event("click"));
    edit(controls.predictors[1].name, "habitat_type", "input");
    edit(controls.predictors[1].source, modelSourceKey(harness.context.rasters[1]));
    edit(controls.responses[0].name, "productivity", "input");
    edit(controls.responses[0].source, modelSourceKey(harness.context.rasters[2]));
    edit(controls.categorical, "habitat_type");
}

/** Provide distinct Catalog IDs including both seasons in the same Item.
 * @param {string[]} ids Requested published descriptors.
 * @return {Object[]} Analysis choices for the fixture's mounted assets.
 */
function regionalRasters(ids) {
    return ids.map((descriptorId, index) => ({
        descriptorId, collectionId: "eolab-mounted-geotiffs", itemId: `geotiff-${(index + 100).toString(16).padStart(24, "0")}`,
        label: `Published ${descriptorId}`, bands: /greenup|season-length/.test(descriptorId)
            ? [{unit: "days"}, {unit: "days"}] : [{unit: "1"}],
    }));
}

test("regional years cover the 431 published rasters and distinguish periods, proxies and seasonal bands", () => {
    const rows = regionalYears.flatMap(regionalVariables);
    const descriptors = new Set(rows.map(row => row.descriptorId));
    assert.equal(descriptors.size, 431);
    assert.ok(descriptors.has("gpw-ugpp-v1-2-0-2000-regional"));
    assert.ok(descriptors.has("mod13q1-061-nirv-p95-2026-regional"));
    assert.ok(!descriptors.has("mod17a3hgf-061-gpp-2026-regional"));
    assert.equal(rows.filter(row => row.band === 2).length, 76);
    assert.equal(rows.filter(row => row.period && row.selected).length, 0);
    assert.equal(regionalVariables(2000).some(row => row.name.includes("time_since_burn")), false);
    assert.equal(regionalVariables(2025).filter(row => row.period).length, 3);
});

test("regional submission uses both seasons, exact Catalog identities, weights and the chosen area without a prepared request", async t => {
    const lookups = [];
    const h = await fixture({}, undefined, async ids => { lookups.push(ids); return regionalRasters(ids); });
    t.after(() => h.controller.destroy());
    h.api.getHabitatEarthEngineOptions = h.api.getHabitatPreparationCoverage = assert.fail;
    const {stack, area} = h.view.setup.inputs;
    assert.equal(h.controller.state.draft.inputs.stack.configuration, null);
    assert.equal(stack.source.value, "catalog");
    assert.equal(stack.regionalYear.value, "2025");
    assert.equal(stack.automatic.hidden, true);
    assert.equal(lookups.length, 1);
    await choosePreparationSelection(h, 1);
    await chooseVector(h, "references", h.context.vectors[1], "South");
    assert.doesNotMatch(area.preparationSelection.status.textContent, /All required inputs/);
    edit(stack.regionalYear, "2024"); await settle();
    const responses = stack.regionalGroups.responses.controls;
    const first = responses.get("mcd12q2_061_greenup_season_1");
    const second = responses.get("mcd12q2_061_greenup_season_2");
    assert.match(second.title.textContent, /Season 2/);
    assert.match(second.detail.textContent, /days/);
    setCheckbox(first.checkbox, true); setCheckbox(second.checkbox, true);
    edit(second.method, "average");
    const predictor = stack.regionalGroups.predictors.controls.get("mod16a2_061_et_mean_rate");
    edit(predictor.weight, "2", "input");
    stack.addPredictor.dispatchEvent(new Event("click"));
    edit(stack.predictors[0].name, "landform", "input");
    edit(stack.predictors[0].source, modelSourceKey(h.context.rasters[1]));
    edit(stack.categorical, "landform");
    assert.equal(h.view.setup.run.disabled, false, stack.status.textContent);
    await h.controller.submit(); await settle();
    const inputs = h.requests[0].inputs;
    assert.deepEqual(inputs.area.selection, preparationSelections[1]);
    assert.equal(inputs.stack.assessmentYear, 2024);
    assert.equal(inputs.stack.categoricalPredictor, "landform");
    assert.deepEqual(inputs.stack.predictorWeights, {mod16a2_061_et_mean_rate: 2});
    assert.equal(inputs.stack.responses.length, 8);
    assert.deepEqual(inputs.stack.responses[6].source, inputs.stack.responses[7].source);
    assert.equal(inputs.stack.responses[7].band, 2);
    assert.equal(inputs.preparation.resampling.response_7, "average");
    assert.deepEqual(Object.keys(inputs.stack.responses[7].source).sort(), ["collectionId", "itemId"]);
    assert.equal(lookups[1].filter(id => id.includes("mcd12q2-061-greenup-2024")).length, 1);
    await h.controller.duplicateRun(); await settle();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "another").inputs, inputs);
});

test("a superseded lookup cannot change the year, and a failed lookup can be retried without Earth Engine", async t => {
    const pending = [];
    const h = await fixture({}, undefined, (ids, signal) => new Promise((resolve, reject) => pending.push({ids, signal, resolve, reject})));
    t.after(() => h.controller.destroy());
    const stack = h.view.setup.inputs.stack;
    edit(stack.regionalYear, "2026");
    assert.equal(pending[0].signal.aborted, true);
    pending[1].reject(new Error("Catalog offline")); await settle();
    assert.match(stack.status.textContent, /Catalog offline/);
    stack.regional.querySelector("button").dispatchEvent(new Event("click"));
    pending[2].resolve(regionalRasters(pending[2].ids)); await settle();
    pending[0].resolve(regionalRasters(pending[0].ids)); await settle();
    assert.match(stack.regionalStatus.textContent, /incomplete/);
    assert.equal(stack.regionalYear.value, "2026");
    assert.equal(stack.regionalGroups.responses.controls.has("mcd12q2_061_greenup_season_1"), false);
    assert.equal(h.controller.state.draft.inputs.stack.configuration, null);
    assert.equal(h.requests.length, 0);
});

test("missing, ambiguous, restricted, wrong-band and replaced sources are never silently selected", () => {
    const variables = regionalVariables(2025);
    const rasters = regionalRasters([...new Set(variables.map(row => row.descriptorId))]);
    const prior = resolveRegionalVariables(variables, rasters, null);
    const [mean, max, fire, count] = rasters;
    const changed = [{...mean, itemId: "geotiff-" + "a".repeat(24)}, max, max, {...fire, analysisRestriction: "Access key required"}, {...count, bands: []}];
    const result = resolveRegionalVariables(variables, changed, prior);
    assert.match(result[0].problem, /source changed/);
    const reloaded = resolveRegionalVariables(variables, changed, result);
    assert.match(reloaded[0].problem, /source changed/);
    assert.equal(reloaded[0].raster.itemId, mean.itemId);
    reloaded[0].selected = false;
    assert.equal(resolveRegionalVariables(variables, changed, reloaded)[0].problem, "");
    assert.match(result[1].problem, /Multiple/);
    assert.match(result[2].problem, /Access key/);
    assert.match(result[3].problem, /Unexpected/);
    assert.match(result[4].problem, /Missing/);
    assert.ok(resolveRegionalVariables(variables, [], null).every(row => !row.selected));
});

test("dataset rows map their own variables for the selected year without starting work while editing", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    const local = {...habitat, id: "local-habitat-fit"};
    h.api.discoverModels = async () => [habitat, local];
    await h.controller.loadLibrary();
    h.controller.setAllowedModelIds([local.id]);
    h.controller.chooseModel(local); await settle();
    const stack = h.view.setup.inputs.stack;
    const row = stack.bandGroups.predictor.controls.get("d20").map;
    assert.equal(row.add.disabled, true);
    await choosePreparationSelection(h);
    edit(stack.year, "2019"); await settle();
    assert.equal(h.requests.length, 0);
    assert.equal(row.add.disabled, false);
    const preview = {...model, id: "habitat-input-map"};
    h.api.discoverModels = async () => [habitat, preview];
    h.api.submitModelRun = async request => { h.requests.push(request); return job({model: preview}); };
    row.add.dispatchEvent(new Event("click")); await settle();
    assert.equal(h.requests[0].inputs.variable.year, 2019);
    assert.equal(h.requests[0].inputs.variable.band, "d20");
});

test("Habitat starts with all datasets selected in collapsed role groups", async () => {
    const h = await fixture(), stack = h.view.setup.inputs.stack;
    const chooser = h.view.elements["library-items"].querySelector("button");
    assert.equal(chooser.getAttribute("aria-label"), "Ecosystem condition");
    assert.equal(h.view.elements["setup-heading"].textContent, "Ecosystem Condition");
    assert.equal(h.view.setup.fields.getAttribute("aria-labelledby"), "models-setup-heading");
    assert.equal(h.view.setup.label.value, "Ecosystem Condition");
    const names = h.view.setup.names.previews;
    const collection = names.querySelector("details");
    assert.equal(collection.querySelector("summary").textContent, "Observed minus expected · 3 map layers");
    assert.deepEqual(collection.querySelectorAll("li").map(previewText), ["Growing cycles", "NDVI 95th percentile", "NDVI median"]);
    assert.match(previewText(names), /response_\[number\]_\[band\]_observed_minus_expected_ecosystem-condition_\[date_time\].tif/);
    assert.match(previewText(names), /diagnostics_ecosystem-condition_\[date_time\].zip/);
    assert.equal(stack.source.value, "earthEngine");
    assert.equal(stack.source.parentElement.textContent, "Input data");
    assert.equal(stack.source.children[0].textContent, "Prepared Earth Engine rasters");
    assert.equal(stack.manual.hidden, true); assert.equal(stack.manual.disabled, true);
    assert.equal(stack.year.value, "2018");
    assert.deepEqual(stack.bandChoices.querySelectorAll("select"), [], "Each prepared band has a direct map action");
    const links = stack.root.querySelectorAll("a");
    assert.equal(links[0].textContent, "NHI Terrestrial Integrity Modeling");
    assert.equal(links[0].href, "https://github.com/springinnovate/nhi-terrestrial-integrity-modeling");
    const administration = links.find(link => link.textContent === "Manage prepared inputs");
    assert.equal(administration.href, "/admin-eolab/habitat");
    assert.equal(administration.target, "_blank");
    assert.equal(administration.rel, "noopener noreferrer");
    const {predictor, response} = stack.bandGroups;
    assert.deepEqual([...predictor.controls.keys()], ["d20", "d25", "d26", "d35"]);
    assert.deepEqual([...response.controls.keys()], ["d04", "d02", "d03"]);
    for (const group of [predictor, response]) {
        assert.equal(group.root.open, false);
        for (const row of group.controls.values()) assert.equal(row.checkbox.checked, true);
    }
    const climate = predictor.controls.get("d25"), landform = predictor.controls.get("d35");
    assert.equal(landform.weight, null);
    assert.equal(response.controls.get("d03").weight, null);
    assert.equal(climate.weight.value, "1");
    assert.equal(climate.checkbox.getAttribute("aria-describedby"), climate.details.id);
    assert.deepEqual(climate.details.querySelectorAll("a").map(a => a.href), earthEngineOptions.datasets.slice(0, 2).map(source => source.url));
    assert.match(climate.periods[0].textContent, /2018 growing season · mean_2m_air_temperature/);
    assert.match(climate.periods[1].textContent, /2018 · Greenup_1, Senescence_1/);
    edit(stack.year, "2015");
    assert.match(climate.periods[0].textContent, /2015 growing season/);
    assert.match(landform.periods[0].textContent, /Fixed map for every assessment year · constant/);
    setCheckbox(climate.checkbox, false);
    assert.equal(climate.weight.disabled, true);
    assert.equal(predictor.controls.get("d20").checkbox.checked, true);
    assert.equal(response.controls.get("d04").checkbox.checked, true);
    assert.deepEqual(h.controller.state.draft.inputs.area.area.selectedBounds, h.context.area.selectedBounds);
    assert.equal(h.requests.length, 0, "Opening the default configuration does not submit a calculation");
    h.controller.destroy();
});

test("Habitat keeps reference choices and the independent optional output mask in the main form", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    const {references, habitat_mask: mask, stack, area} = h.view.setup.inputs;
    assert.equal(mask.root.parentElement, h.view.setup.fields);
    for (const control of [mask.source, references.source, area.preparationSelection.source]) {
        for (let node = control; node && node !== h.view.setup.fields; node = node.parentElement) {
            assert.notEqual(node.tagName, "details");
            assert.equal(node.hidden, false);
        }
    }
    assert.equal(mask.root.contains(mask.source), true);
    assert.equal(mask.root.contains(references.source), false);
    assert.equal(mask.root.contains(area.preparationSelection.source), false);
    assert.equal(mask.source.parentElement.textContent, "Output mask (optional) — calculate scores only where the mask is 1");
    assert.equal(mask.source.getAttribute("aria-describedby"), mask.reason.id);
    assert.equal(mask.reason.hidden, true);
    assert.equal(references.areaDescription.hidden, true);
    assert.deepEqual(h.view.setup.fields.querySelectorAll("p").filter(node => [
        "Date and time are added automatically.", "Choose reference sites above.",
        "Leave None selected to run without this optional input.", "Limits results to cells with a mask value of 1 on the output grid.",
    ].includes(node.textContent)), []);
    assert.deepEqual(area.preparationSelection.root.querySelectorAll("button").filter(node =>
        ["Refresh areas", "Check coverage again"].includes(node.textContent)), []);
    assert.equal(references.choiceHint.textContent, "Choose either polygon features or a raster for the reference sites.");
    assert.equal(references.choiceHint.hidden, false);
    assert.ok(references.source.getAttribute("aria-describedby").split(" ").includes(references.choiceHint.id));

    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const reference = captureModelSubmission(h.controller.state.draft, "before-output-mask").inputs.references;
    edit(mask.source, modelSourceKey(h.context.rasters[4]));
    edit(mask.resampling, "mode");
    assert.equal(mask.source.value, modelSourceKey(h.context.rasters[4]));
    const selected = captureModelSubmission(h.controller.state.draft, "selected-output-mask").inputs;
    assert.deepEqual(selected.references, reference);
    assert.deepEqual(selected.habitat_mask, {collectionId: h.context.rasters[4].collectionId, itemId: h.context.rasters[4].itemId});
    assert.equal(selected.preparation.resampling.habitat_mask, "mode");

    chooseStack(h); await settle();
    const manual = captureModelSubmission(h.controller.state.draft, "manual-output-mask").inputs;
    assert.deepEqual(manual.references, reference);
    assert.deepEqual(manual.habitat_mask, selected.habitat_mask);
    assert.equal(mask.source.value, modelSourceKey(h.context.rasters[4]));
    assert.equal(mask.root.hidden, false);
    edit(stack.source, "earthEngine"); await settle();
    const automatic = captureModelSubmission(h.controller.state.draft, "automatic-output-mask").inputs;
    assert.deepEqual(automatic.references, reference);
    assert.deepEqual(automatic.habitat_mask, selected.habitat_mask);
    assert.equal(mask.source.value, modelSourceKey(h.context.rasters[4]));
    assert.equal(mask.root.hidden, false);

    edit(mask.source, "");
    assert.equal(mask.source.value, "");
    const cleared = captureModelSubmission(h.controller.state.draft, "cleared-output-mask").inputs;
    assert.equal(cleared.habitat_mask, null);
    assert.deepEqual(cleared.references, reference);
    assert.equal(cleared.preparation.resampling.habitat_mask, undefined);
});

for (const area of [undefined, {kind: "wholeRaster"}]) test(`Habitat retains a separate manual viewport choice instead of ${area ? "a whole raster" : "an absent area"}`, () => {
    const viewportBounds = {west: -109, south: 46, east: -107, north: 48};
    const draft = createModelDraft(habitat, {area, viewportBounds}, "default-area");
    assert.equal(draft.inputs.stack.kind, "earthEngine");
    assert.equal(draft.setupState.selectedSelection, null);
    assert.equal(draft.inputs.area.areaMode, "viewport");
    assert.deepEqual(draft.inputs.area.area, {kind: "selectedArea", selectedBounds: viewportBounds});
});

test("Default GEE setup requires a preparation selection even when the map cannot supply one", async () => {
    const h = await fixture({area: undefined});
    const areaChoice = h.view.setup.inputs.area.preparationSelection;
    assert.equal(areaChoice.source.parentElement.textContent, "Analysis area");
    assert.equal(areaChoice.source.children[0].textContent, "Choose an area…");
    assert.equal(areaChoice.help.textContent, "Areas are configured by your administrator.");
    assert.equal(areaChoice.status.textContent, "");
    assert.equal(areaChoice.status.hidden, true);
    assert.equal(areaChoice.sourceDetails.hidden, true);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    assert.equal(h.controller.state.draft.inputs.area.area, null);
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "no-area"), /area with prepared inputs/i);
    await choosePreparationSelection(h);
    assert.equal(areaChoice.status.hidden, false);
    assert.equal(areaChoice.sourceDetails.hidden, false);
    assert.equal(Boolean(areaChoice.sourceDetails.open), false);
    assert.equal(areaChoice.sourceDetails.children[0].textContent, "Area source");
    assert.equal(areaChoice.selectionDetails.parentElement, areaChoice.sourceDetails);
    assert.equal(h.view.setup.run.disabled, false);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "preparation-selection").inputs.area,
        {kind: "catalogSelection", selection: preparationSelections[0]});
    h.controller.destroy();
});

for (const [label, areaIndex, referenceIndex, withMask, family] of [
    ["Catalog area and uploaded reference sites", 0, 1, false, "ridge"],
    ["uploaded area and Catalog reference sites", 1, 0, false, "lasso"],
    ["raster reference sites and an assessment mask", 0, null, true, "xgboost"],
]) test(`Habitat submits ${label} through the ordinary Models workflow`, async () => {
    const h = await fixture(); chooseStack(h);
    await chooseVector(h, "area", h.context.vectors[areaIndex], "North");
    const references = h.view.setup.inputs.references;
    if (referenceIndex === null) {
        edit(references.source, `raster:${modelSourceKey(h.context.rasters[3])}`);
        assert.match(references.maskHint.textContent, /^Nonzero cells inside the analysis area are reference sites, including negative values\. Excludes NoData/);
        assert.match(references.maskHint.textContent, /Excludes NoData and nonfinite values\./);
        assert.doesNotMatch(references.maskHint.textContent, /greater than zero/);
    } else {
        await chooseVector(h, "references", h.context.vectors[referenceIndex], "South");
        assert.equal(h.view.setup.inputs.area.selectedCount.textContent, "3 of 8 features selected");
        assert.equal(references.selectedCount.textContent, "1 of 8 features selected");
    }
    assert.equal(references.source.required, true);
    assert.equal(references.maskGroup.hidden, referenceIndex !== null);
    assert.equal(references.resampling, undefined);
    assert.equal(h.view.setup.inputs.habitat_mask.source.required, false);
    if (withMask) edit(h.view.setup.inputs.habitat_mask.source, modelSourceKey(h.context.rasters[4]));
    assert.equal(h.requests.length, 0); assert.equal(h.view.setup.run.disabled, false);
    assert.equal(h.view.setup.parameters.family.value, "ridge");
    edit(h.view.setup.parameters.family, family);
    await h.controller.submit();
    assert.equal(h.requests.length, 1); assert.equal(h.controller.state.error, "");
    const request = h.requests[0], sources = h.context.rasters.map(({collectionId, itemId}) => ({collectionId, itemId}));
    assert.deepEqual(request.inputs.stack, {predictors: [{name: "environment", source: sources[0]}, {name: "habitat_type", source: sources[1]}],
        responses: [{name: "productivity", source: sources[2]}], categoricalPredictor: "habitat_type"});
    assert.equal(request.inputs.area.selection.filter.rules[0].value, "North");
    assert.equal(request.inputs.area.selection.uploadId, h.context.vectors[areaIndex].uploadId);
    if (referenceIndex === null) assert.deepEqual(request.inputs.references, {kind: "raster", source: sources[3]});
    else {
        assert.equal(request.inputs.references.kind, "vector");
        assert.equal(request.inputs.references.selection.filter.rules[0].value, "South");
        assert.equal(request.inputs.references.selection.uploadId, h.context.vectors[referenceIndex].uploadId);
    }
    assert.deepEqual(request.inputs.habitat_mask, withMask ? sources[4] : null);
    assert.deepEqual(request.parameters, {family});
    h.controller.destroy();
});

test("reference choices retain upload provenance after selection and a display-name change", async () => {
    const h = await fixture();
    const references = h.view.setup.inputs.references;
    const groups = references.source.querySelectorAll("optgroup");
    assert.equal(groups.find(group => group.label === "Your uploads").children[0].textContent, "Uploaded sites · Polygons");
    assert.equal(groups.find(group => group.label === "Map layers").children[0].textContent, "Catalog basins · Polygons");
    await chooseVector(h, "references", h.context.vectors[1], "South");
    assert.equal(references.sourceOrigin.textContent, "Uploaded by you");
    assert.equal(references.sourceOrigin.hidden, false);
    h.context.vectors[1].label = "Trusted reference sites";
    h.controller.refreshMapLayers();
    assert.equal(references.sourceOrigin.textContent, "Uploaded by you");
    assert.deepEqual(references.source.getAttribute("aria-describedby").split(" ").sort(),
        [references.choiceHint.id, references.sourceOrigin.id].sort());
    h.controller.destroy();
});

test("uploaded raster reference sites keep their origin in choices, saved runs and duplication", async () => {
    const h = await fixture(); chooseStack(h);
    const source = {kind: "uploadedRaster", uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d"};
    const mask = {...source, label: "Trusted mask", visible: false};
    h.context.rasters.push(mask); h.controller.refreshMapLayers();
    const controls = h.view.setup.inputs.references;
    const uploadGroup = controls.source.querySelectorAll("optgroup").find(group => group.label === "Your uploads");
    assert.deepEqual(uploadGroup.children.map(option => option.textContent), ["Uploaded sites · Polygons", "Trusted mask · Raster mask (hidden on map)"]);
    edit(controls.source, `raster:${modelSourceKey(mask)}`); await settle();
    assert.match(controls.maskHint.textContent, /1 marks a reference site.*0 and NoData/);
    assert.doesNotMatch(controls.maskHint.textContent, /negative/);
    assert.equal(controls.sourceOrigin.textContent, "");
    assert.equal(controls.sourceOrigin.hidden, true);
    assert.doesNotMatch(controls.source.getAttribute("aria-describedby"), /source-origin/);
    const south = {...mask, sourceName: "Mask", label: "South", visible: true};
    const north = {...south, uploadId: "f7c85228-d9a7-4782-a09d-5c318890cd82", label: "North"};
    h.context.rasters.splice(-1, 1, north, {...north, label: "North copy"}, south, {...south, label: "South copy", visible: false});
    h.controller.refreshMapLayers();
    const choices = controls.source.querySelectorAll("option").filter(option => option.textContent.includes("Raster mask"));
    assert.equal(choices.length, 2);
    assert.equal(choices[0].textContent, "North, North copy · Mask (2) · Raster mask");
    assert.equal(choices[1].textContent, "South, South copy · Mask (1) · Raster mask");
    const {stack, habitat_mask: output} = h.view.setup.inputs;
    for (const field of [output, stack.predictors[0], stack.responses[0]]) {
        assert.deepEqual(field.source.querySelectorAll("option").filter(option => option.parentElement.label === "Your uploads")
            .map(option => option.textContent), ["North, North copy · Mask (2)", "South, South copy · Mask (1)"]);
    }
    edit(controls.source, choices[1].value);
    assert.equal(controls.rasterReason.textContent, "Mask (1) · 2 on map · 1 visible · South, South copy");
    assert.ok(controls.source.getAttribute("aria-describedby").split(" ").includes(controls.rasterReason.id));
    south.visible = false;
    h.context.rasters.reverse();
    h.controller.refreshMapLayers();
    assert.equal(controls.rasterReason.textContent, "Mask (1) · 2 on map · 0 visible · South, South copy");
    assert.equal(controls.source.value, choices[1].value);
    assert.match(controls.maskHint.textContent, /1 marks a reference site/);
    h.context.rasters.splice(0, 4,
        {...north, label: 'Basin 1 "West", Basin 2'}, {...north, label: "Basin 3 “East”"},
        {...south, label: 'Basin 1 "West"'}, {...south, label: "Basin 2, Basin 3 “East”"});
    h.controller.refreshMapLayers();
    const basins = controls.source.querySelectorAll("option").filter(option => option.textContent.includes("Raster mask"));
    assert.deepEqual(basins.map(option => option.textContent), [
        '“Basin 1 "West", Basin 2”, "Basin 3 “East”" · Mask (2) · Raster mask',
        '“Basin 1 "West"”, "Basin 2, Basin 3 “East”" · Mask (1) · Raster mask (hidden on map)',
    ]);
    assert.equal(controls.rasterReason.textContent, 'Mask (1) · 2 on map · 0 visible · “Basin 1 "West"”, "Basin 2, Basin 3 “East”"');
    assert.equal(h.view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(h.requests[0].inputs.references, {kind: "raster", source});
    const saved = h.view.run.inputsBody.children[0].children.map(child => child.textContent);
    assert.ok(saved.some(text => text.includes("Uploaded by you") && text.includes("1 marks a reference site")));
    assert.ok(saved.every(text => !text.includes("undefined")));
    await h.controller.duplicateRun(); await settle();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "copied-upload").inputs.references, {kind: "raster", source});
    h.context.rasters = h.context.rasters.filter(value => value.uploadId !== source.uploadId); h.controller.refreshMapLayers();
    assert.equal(h.view.setup.run.disabled, true);
    assert.match(h.view.setup.inputs.references.rasterReason.textContent, /no longer available/);
    assert.equal(h.controller.state.draft.inputs.references.maskRaster.available, false);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "removed-upload"), /no longer available/);
    h.controller.destroy();
});

test("Habitat stack edits preserve other rows and require unambiguous roles before Run", async () => {
    const h = await fixture(), controls = h.view.setup.inputs.stack;
    assert.equal(h.view.setup.run.disabled, true);
    chooseStack(h);
    edit(h.view.setup.inputs.references.source, `raster:${modelSourceKey(h.context.rasters[3])}`);
    await settle();
    assert.equal(h.view.setup.run.disabled, false);
    const category = controls.predictors[1].name;
    category.focus(); edit(category, "", "input");
    assert.equal(h.view.setup.run.disabled, true);
    edit(category, "land_class", "input");
    assert.equal(h.doc.activeElement, category); assert.equal(controls.categorical.value, "land_class");
    edit(controls.responses[0].name, "environment", "input");
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "duplicate-name"), /unique|different|duplicate/i);
    edit(controls.responses[0].name, "response", "input");
    edit(controls.responses[0].source, modelSourceKey(h.context.rasters[4]));
    controls.addResponse.dispatchEvent(new Event("click"));
    assert.equal(h.view.setup.run.disabled, true);
    edit(controls.responses[1].name, "productivity", "input");
    edit(controls.responses[1].source, modelSourceKey(h.context.rasters[2]));
    edit(controls.responses[1].resampling, "cubic");
    const remaining = controls.responses[1].name;
    controls.responses[0].remove.dispatchEvent(new Event("click"));
    assert.equal(controls.responses[0].name, remaining);
    assert.equal(controls.responses[0].resampling.value, "cubic");
    const stack = captureModelSubmission(h.controller.state.draft, "edited-stack").inputs.stack;
    assert.deepEqual(stack.responses, [{name: "productivity", source: {collectionId: h.context.rasters[2].collectionId, itemId: h.context.rasters[2].itemId}}]);
    assert.equal(stack.predictors[0].name, "environment"); assert.equal(stack.categoricalPredictor, "land_class");
    controls.predictors[1].remove.dispatchEvent(new Event("click"));
    assert.equal(h.view.setup.run.disabled, false);
    const continuous = captureModelSubmission(h.controller.state.draft, "removed-category").inputs.stack;
    assert.deepEqual(continuous.predictors, stack.predictors.slice(0, 1));
    assert.equal(continuous.categoricalPredictor, null);
    h.controller.destroy();
});

test("Habitat duplicates a large mixed stack and preserves unavailable private selections", async () => {
    const h = await fixture(), artifacts = fileManifest(), parentId = "2".repeat(32);
    artifacts.jobId = parentId;
    for (const file of artifacts.files) file.url = `/api/processing/jobs/${parentId}/artifacts/${file.artifactId}`;
    const parent = job({jobId: parentId, status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    h.controller.rememberRun(parent);
    h.context.rasters.push(...Array.from({length: 17}, (_, index) => ({collectionId: "eolab-mounted-geotiffs",
        itemId: `geotiff-${(index + 10).toString(16).padStart(24, "0")}`, label: `Response ${index + 1}`})));
    const saved = {kind: "pinnedRaster", pinId: "a".repeat(32)};
    h.context.rasters.push(runRasterLayer(parent), {...saved, label: "Rainfall", visible: false});
    h.controller.refreshMapLayers(); chooseStack(h);
    const source = h.controller.state.draft.sources.find(value => value.kind === "runArtifact");
    const controls = h.view.setup.inputs.stack;
    edit(controls.responses[0].source, modelSourceKey(source));
    for (let index = 0; index < 17; index += 1) {
        controls.addResponse.dispatchEvent(new Event("click"));
        edit(controls.responses[index + 1].name, `response_${index + 1}`, "input");
        edit(controls.responses[index + 1].source, modelSourceKey(h.context.rasters[index + 5]));
    }
    await chooseVector(h, "area", h.context.vectors[0], "North");
    await chooseVector(h, "references", h.context.vectors[1], "South");
    edit(controls.responses[1].source, modelSourceKey(saved));
    edit(h.view.setup.inputs.habitat_mask.source, modelSourceKey(saved));
    const withSaved = captureModelSubmission(h.controller.state.draft, "saved-stack").inputs;
    assert.deepEqual(withSaved.stack.responses[1].source, saved);
    assert.deepEqual(withSaved.habitat_mask, saved);
    edit(controls.responses[1].source, modelSourceKey(h.context.rasters[5]));
    edit(h.view.setup.inputs.habitat_mask.source, modelSourceKey(source));
    assert.equal(h.view.setup.inputs.habitat_mask.reason.hidden, true);
    assert.equal(controls.responses[0].raster.reason.hidden, true);
    await h.controller.submit();
    assert.equal(h.requests.length, 1);
    const expected = structuredClone(h.requests[0].inputs);
    assert.equal(expected.stack.responses.length, 18);
    assert.deepEqual(expected.stack.responses[0].source, {kind: "runArtifact", jobId: parentId, artifactId: source.artifactId});
    assert.equal(new Set(expected.stack.responses.map(value => modelSourceKey(value.source))).size, 18);
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.inputs.stack.kind, "manual");
    const references = h.view.setup.inputs.references;
    assert.equal(references.source.value, "captured");
    assert.equal(references.source.children.find(option => option.value === "captured").textContent, "Area from original run");
    assert.match(references.areaDescription.textContent, /BASIN equals "South"/);
    assert.equal(references.vectorGroup.hidden, true);
    h.context.vectors.forEach(value => { value.filter = {enabled: false, match: "all", rules: []}; });
    h.context.area.selectedBounds.west = -5; h.controller.refreshMapLayers(); h.controller.refreshMapArea();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "copied-stack").inputs, expected);
    assert.equal(h.requests.length, 1);
    h.controller.rememberRun({...parent, status: "expired", updatedAt: "2026-10-09T00:00:00Z",
        artifacts: {...artifacts, availability: "unavailable", files: []}});
    h.controller.refreshMapLayers();
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "expired-parent"), /available|expired/i);
    const draft = h.controller.state.draft;
    assert.equal(draft.inputs.stack.responses[0].raster.artifactId, source.artifactId);
    assert.equal(draft.inputs.habitat_mask.raster.artifactId, source.artifactId);
    assert.equal(h.view.setup.inputs.habitat_mask.reason.hidden, false);
    assert.match(h.view.setup.inputs.habitat_mask.reason.textContent, /no longer available/);
    assert.equal(h.view.setup.inputs.stack.responses[0].raster.reason.hidden, false);
    assert.match(h.view.setup.inputs.stack.responses[0].raster.reason.textContent, /no longer available/);
    edit(h.view.setup.inputs.stack.responses[0].source, modelSourceKey(h.context.rasters[2]));
    assert.equal(h.view.setup.run.disabled, true, "The unavailable optional mask must not become an omitted mask");
    edit(h.view.setup.inputs.habitat_mask.source, "");
    assert.equal(h.view.setup.run.disabled, false);
    assert.equal(h.view.setup.inputs.habitat_mask.reason.hidden, true);
    assert.equal(h.view.setup.inputs.habitat_mask.reason.textContent, "");
    assert.equal(captureModelSubmission(draft, "mask-omitted").inputs.habitat_mask, null);
    h.controller.destroy();
});

test("Habitat keeps raster reference and assessment choices separate through duplication and removal", async () => {
    const h = await fixture(); chooseStack(h);
    edit(h.view.setup.inputs.references.source, `raster:${modelSourceKey(h.context.rasters[3])}`);
    edit(h.view.setup.inputs.habitat_mask.source, modelSourceKey(h.context.rasters[4]));
    await settle();
    await h.controller.submit(); await h.controller.duplicateRun();
    const mask = h.view.setup.inputs.habitat_mask;
    assert.equal(mask.root.parentElement, h.view.setup.fields);
    assert.equal(mask.root.hidden, false);
    assert.equal(mask.source.value, modelSourceKey(h.context.rasters[4]));
    assert.equal(mask.source.parentElement.textContent, "Output mask (optional) — calculate scores only where the mask is 1");
    assert.equal(h.controller.state.draft.model.inputs.habitat_mask.label, "Habitat assessment mask");
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "copied-masks").inputs, h.requests[0].inputs);
    h.context.rasters.pop(); h.controller.refreshMapLayers();
    const unavailableMask = mask.source.querySelectorAll("option").find(option => option.value === mask.source.value);
    assert.equal(unavailableMask.disabled, true);
    assert.match(unavailableMask.textContent, /Assessment mask.*unavailable/);
    assert.equal(mask.reason.hidden, false);
    assert.match(mask.reason.textContent, /no longer available/);
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "missing-mask"), /available|Map layers|mask/i);
    edit(h.view.setup.inputs.habitat_mask.source, "");
    assert.equal(mask.source.value, "");
    assert.equal(h.view.setup.run.disabled, false);
    const inputs = captureModelSubmission(h.controller.state.draft, "without-mask").inputs;
    assert.deepEqual(inputs.references, h.requests[0].inputs.references); assert.equal(inputs.habitat_mask, null);
    const parentId = "2".repeat(32), artifacts = fileManifest();
    artifacts.jobId = parentId;
    for (const file of artifacts.files) file.url = `/api/processing/jobs/${parentId}/artifacts/${file.artifactId}`;
    const parent = job({jobId: parentId, status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    h.context.rasters.push(runRasterLayer(parent));
    h.controller.rememberRun(parent); h.controller.refreshMapLayers();
    const privateReference = h.controller.state.draft.sources.find(source => source.kind === "runArtifact");
    const referenceControls = h.view.setup.inputs.references;
    edit(referenceControls.source, `raster:${modelSourceKey(privateReference)}`);
    assert.equal(h.jobs.tracked.has(parentId), true);
    edit(referenceControls.source, "");
    assert.equal(h.jobs.tracked.has(parentId), false);
    edit(referenceControls.source, `raster:${modelSourceKey(privateReference)}`);
    assert.equal(h.jobs.tracked.has(parentId), true); assert.equal(h.view.setup.run.disabled, false);
    edit(referenceControls.source, "");
    h.controller.rememberRun({...parent, status: "expired", updatedAt: "2026-10-09T00:00:00Z",
        artifacts: {...artifacts, availability: "unavailable", files: []}});
    h.controller.refreshMapLayers();
    const unavailable = referenceControls.source.querySelectorAll("option").find(option => option.value === `raster:${modelSourceKey(privateReference)}`);
    assert.equal(unavailable.disabled, true);
    assert.match(unavailable.textContent, /unavailable/);
    h.controller.chooseArea("references", "raster");
    assert.equal(h.controller.state.draft.inputs.references.maskRaster.artifactId, privateReference.artifactId);
    assert.equal(h.controller.state.draft.inputs.references.maskRaster.available, false);
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "expired-reference"), /available|expired/i);
    h.controller.destroy();
});

test("Habitat shows score and predictor distance before response maps and omits a legacy mask", async () => {
    const h = await fixture(); chooseStack(h);
    edit(h.view.setup.inputs.references.source, `raster:${modelSourceKey(h.context.rasters[3])}`);
    const artifacts = fileManifest(), [primary, diagnostics, provenance] = artifacts.files;
    Object.assign(primary, {name: "reference_similarity", label: "Reference similarity score", displayName: "Reference similarity score · Habitat condition"});
    Object.assign(diagnostics, {name: "diagnostics", label: "Response diagnostics", displayName: "Response diagnostics · Habitat condition",
        filename: "diagnostics.zip", mediaType: "application/zip"});
    const differences = ["canopy", "productivity"].map((name, index) => {
        const artifactId = (index + 1).toString().repeat(32);
        return {...primary, artifactId, name: `response_${index + 1}_${name}_observed_minus_expected`,
            label: `Observed minus expected · ${name}`, filename: `${name}_observed_minus_expected.tif`,
            url: `/api/processing/jobs/${artifacts.jobId}/artifacts/${artifactId}`};
    });
    const environmental = [["environmental_applicability", "Predictor distance within 95th-percentile cutoff?"],
        ["environmental_distance", "Predictor distance to nearest reference (in standard deviations)"]].map(([name, label], index) => {
        const artifactId = (index + 3).toString().repeat(32);
        return {...primary, name, label, artifactId, filename: `${name}.tif`,
            url: `/api/processing/jobs/${artifacts.jobId}/artifacts/${artifactId}`};
    });
    artifacts.files = [diagnostics, ...differences, ...environmental, provenance, primary];
    h.api.getJob = async () => job({model: habitat, status: "ready", expiresAt: artifacts.expiresAt, artifacts,
        result: {...clipResult, name: primary.name, label: primary.label}});
    h.controller.outputState = (_jobId, artifactId, file) => ({canShow: file.mediaType === "image/tiff", onMap: h.shownFiles.includes(artifactId)});
    await settle();
    await h.controller.submit();
    assert.equal(h.controller.state.error, "");
    const [result, distance, canopy, productivity, details] = h.view.run.result.children;
    assert.equal(result.children[0].textContent, primary.label);
    assert.equal(distance.children[0].textContent, environmental[1].label);
    assert.ok(result.children.some(node => node.textContent.includes("0 to 1")));
    assert.equal(details.className, "models-details"); assert.equal(Boolean(details.open), false);
    assert.equal(result.children.at(-2).children[0].hidden, false);
    assert.deepEqual([canopy, productivity].map(card => card.children[0].textContent), differences.map(file => file.label));
    assert.match(distance.children[1].textContent, /Zero means an exact match/);
    distance.children.at(-2).children[0].dispatchEvent(new Event("click"));
    assert.deepEqual(h.shownFiles.splice(0), [environmental[1].artifactId]);
    const buttons = [result, canopy, productivity].map(card => card.children.at(-2).children[0]);
    assert.deepEqual(buttons.map(button => button.textContent), ["Show on map", "Show on map", "Show on map"]);
    assert.equal(buttons[0].getAttribute("aria-label"), `Show on map: ${primary.label}`);
    assert.deepEqual(h.shownFiles, []);
    buttons[2].dispatchEvent(new Event("click")); h.controller.render();
    assert.deepEqual(buttons.map(button => button.textContent), ["Show on map", "Show on map", "On map"]);
    buttons[2].dispatchEvent(new Event("click")); buttons[1].dispatchEvent(new Event("click"));
    assert.deepEqual(h.shownFiles, [differences[1].artifactId, differences[0].artifactId]);
    assert.equal(details.children[1].children[0].textContent, diagnostics.displayName);
    assert.equal(details.children[1].children.at(-2).children[0].hidden, true);
    assert.equal(details.children[1].children.at(-2).children[1].href, diagnostics.url);
    const savedInputs = h.view.run.inputsBody.children[0].children.map(node => node.textContent);
    assert.ok(savedInputs.includes("Predictor: environment")); assert.ok(savedInputs.includes("Observed response: productivity"));
    assert.ok(savedInputs.includes("Predictor: habitat_type (categorical)"));
    assert.equal(savedInputs[savedInputs.indexOf("Habitat assessment mask") + 1], "None");
    h.controller.destroy();
});

test("Habitat manual runs retain independent resampling without grid controls", async () => {
    const h = await fixture();
    chooseStack(h);
    const stack = h.view.setup.inputs.stack;
    const references = h.view.setup.inputs.references, mask = h.view.setup.inputs.habitat_mask;
    edit(references.source, `raster:${modelSourceKey(h.context.rasters[3])}`);
    edit(mask.source, modelSourceKey(h.context.rasters[4]));
    edit(stack.responses[0].source, modelSourceKey(h.context.rasters[0]));
    await settle();
    assert.equal(h.view.setup.fields.querySelectorAll("legend").some(node => node.textContent === "Raster preparation"), false);
    assert.equal(h.view.setup.fields.querySelectorAll("select").some(node => node.id === "models-preparation-projection"), false);
    edit(stack.predictors[0].weight, "0.25", "input");
    assert.equal(stack.predictors[1].weight.disabled, true);
    edit(stack.predictors[0].resampling, "bilinear"); edit(stack.predictors[1].resampling, "mode");
    edit(stack.responses[0].resampling, "average"); edit(mask.resampling, "cubic");
    edit(stack.predictors[1].name, "renamed_class", "input");
    await settle();
    edit(stack.predictors[1].source, modelSourceKey(h.context.rasters[4])); await settle();
    assert.equal(stack.predictors[1].resampling.value, "mode");
    assert.equal(h.view.setup.run.disabled, false);
    h.controller.state.draft.inputs.references.resampling = "bilinear";
    await h.controller.submit();
    const expected = {resampling: {predictor_0: "bilinear", predictor_1: "mode", response_0: "average", reference_mask: "nearest", habitat_mask: "cubic"}};
    assert.deepEqual(h.requests[0].inputs.preparation, expected);
    assert.deepEqual(h.requests[0].inputs.stack.predictorWeights, {environment: 0.25});
    const saved = h.view.run.inputsBody.children[0].children.map(child => child.textContent);
    assert.ok(saved.includes("EPSG:6933 · pixel size 500 × 500 · origin 0, 0"));
    h.controller.state.invocation.inputs.preparation.resampling.reference_mask = "bilinear";
    await h.controller.duplicateRun(); await settle();
    assert.equal(h.controller.state.draft.inputs.references.resampling, "nearest");
    h.context.rasters.reverse(); h.controller.refreshMapLayers();
    const copied = captureModelSubmission(h.controller.state.draft, "copied-grid");
    assert.deepEqual(copied.inputs.preparation, expected);
    assert.deepEqual(copied.inputs.stack.predictorWeights, {environment: 0.25});
    assert.equal(h.view.setup.inputs.stack.responses[0].resampling.value, "average");
    assert.equal(h.view.setup.inputs.habitat_mask.resampling.value, "cubic");
    edit(h.view.setup.inputs.references.source, "");
    await chooseVector(h, "references", h.context.vectors[1], "South");
    edit(h.view.setup.inputs.habitat_mask.source, "");
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "active-methods").inputs.preparation.resampling,
        {predictor_0: "bilinear", predictor_1: "mode", response_0: "average"});
    h.controller.destroy();
});

test("Earth Engine runs capture and duplicate dataset choices, year, area and reference filter", async () => {
    const h = await fixture();
    h.context.rasters = []; h.controller.refreshMapLayers();
    h.context.viewportBounds = {west: -109, south: 46, east: -107, north: 48};
    const stack = h.view.setup.inputs.stack;
    edit(stack.source, "manual");
    edit(h.view.setup.inputs.area.source, "whole");
    edit(stack.source, "earthEngine");
    assert.equal(stack.manual.hidden, true); assert.equal(stack.manual.disabled, true);
    assert.equal(stack.automatic.disabled, false); assert.equal(stack.year.value, "2018");
    assert.equal(h.view.setup.inputs.area.group.hidden, true);
    assert.equal(h.view.setup.inputs.area.preparationSelection.root.hidden, false);
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[1], "South");
    setCheckbox(stack.bandGroups.predictor.controls.get("d20").checkbox, false);
    setCheckbox(stack.bandGroups.response.controls.get("d04").checkbox, false);
    const collection = h.view.setup.names.previews.querySelector("details");
    assert.equal(collection.querySelector("summary").textContent, "Observed minus expected · 2 map layers");
    assert.deepEqual(collection.querySelectorAll("li").map(previewText), ["NDVI 95th percentile", "NDVI median"]);
    const weight = stack.bandGroups.predictor.controls.get("d25").weight;
    edit(weight, "0", "input");
    assert.match(stack.status.textContent, /weight greater than zero/);
    edit(weight, "2.5", "input");
    const family = h.view.setup.parameters.family;
    assert.equal(family.parentElement.textContent, "Response model family");
    assert.equal(family.value, "ridge");
    assert.deepEqual(family.children.map(option => option.textContent), ["Ridge", "Lasso", "Random forest", "XGBoost"]);
    edit(family, "random_forest");
    edit(stack.year, "2017");
    assert.equal(h.view.setup.run.disabled, true);
    await settle();
    assert.equal(h.view.setup.run.disabled, false);
    await h.controller.submit();
    const expected = h.requests[0].inputs;
    assert.deepEqual(expected.stack, {kind: "earthEngine", year: 2017,
        predictorBands: ["d25", "d26", "d35"], responseBands: ["d02", "d03"], predictorWeights: {d25: 2.5}});
    assert.deepEqual(expected.area, {kind: "catalogSelection", selection: preparationSelections[0]});
    assert.deepEqual(expected.preparation, {resampling: {}});
    const summary = h.view.run.inputsBody.children[0].children.map(child => child.textContent);
    assert.equal(h.requests[0].parameters.family, "random_forest");
    assert.ok(summary.includes("Random forest"));
    assert.ok(summary.includes("Predictor distance weight for Growing season climate"));
    assert.ok(summary.includes("2.5"));
    assert.ok(summary.includes("Prepared Earth Engine rasters · Assessment year 2017"));
    assert.ok(summary.includes("Predictor bands")); assert.ok(summary.includes("Growing season climate, Rainfall variability, Landform class"));
    assert.ok(summary.includes("Observed response bands")); assert.ok(summary.includes("NDVI 95th percentile, NDVI median"));
    await h.controller.duplicateRun();
    assert.equal(h.view.setup.parameters.family.value, "random_forest");
    h.context.viewportBounds.west = -110; h.controller.refreshMapArea();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "duplicate-auto").inputs, expected);
    assert.equal(h.view.setup.inputs.stack.source.value, "earthEngine");
    assert.equal(h.view.setup.inputs.stack.year.value, "2017");
    assert.equal(h.view.setup.inputs.stack.bandGroups.predictor.controls.get("d20").checkbox.checked, false);
    assert.equal(h.view.setup.inputs.stack.bandGroups.response.controls.get("d04").checkbox.checked, false);
    h.controller.state.draft.inputs.area.area = {kind: "wholeRaster"};
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "saved-only").inputs.area, expected.area);
    await choosePreparationSelection(h, null);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "missing-area"), /Choose an area/);
    h.controller.destroy();
});

test("new and duplicated prepared fits omit interpolation choices for both dataset roles", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const groups = h.view.setup.inputs.stack.bandGroups;
    for (const role of ["predictor", "response"]) {
        for (const row of groups[role].controls.values()) assert.equal("interpolation" in row, false);
    }
    await h.controller.submit();
    assert.equal(h.requests[0].inputs.stack.interpolation, undefined);
    h.requests[0].inputs.stack.interpolation = {era5_daily: "bilinear", landsat_ndvi: "bicubic"};
    await h.controller.duplicateRun(); await settle();
    assert.equal(captureModelSubmission(h.controller.state.draft, "copied-methods").inputs.stack.interpolation, undefined);
});

test("dataset roles remain independent and keep focus and disclosure state through refreshes", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const stack = h.view.setup.inputs.stack, predictors = stack.bandGroups.predictor, responses = stack.bandGroups.response;
    const checkbox = predictors.controls.get("d25").checkbox;
    predictors.root.open = true; checkbox.focus();
    setCheckbox(checkbox, false);
    assert.equal(h.doc.activeElement, checkbox);
    assert.equal(predictors.root.open, true); assert.equal(responses.root.open, false);
    assert.equal(responses.controls.get("d04").checkbox.checked, true);
    assert.equal(predictors.summary.textContent, "Predictor bands · 3 selected");
    edit(stack.year, "2019");
    edit(stack.source, "manual"); edit(stack.source, "earthEngine");
    h.view.setup.inputs.stack.retry.dispatchEvent(new Event("click")); await settle();
    assert.equal(predictors.controls.get("d25").checkbox, checkbox);
    assert.equal(h.doc.activeElement, checkbox); assert.equal(checkbox.checked, false);
    assert.equal(predictors.root.open, true); assert.equal(responses.root.open, false);
    setCheckbox(checkbox, true); await settle();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "all-datasets").inputs.stack,
    {kind: "earthEngine", year: 2019, predictorBands: ["d20", "d25", "d26", "d35"],
        responseBands: ["d04", "d02", "d03"]});
});

test("saved run dataset identities appear before optional labels and distinguish equal-size selections", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const saved = captureModelSubmission(h.controller.state.draft, "saved-datasets");
    saved.inputs.stack.predictorBands = ["d25", "d35"];
    saved.inputs.stack.responseBands = ["d03"];
    h.api.readModelInvocation = async () => ({...structuredClone(saved), model: {...habitat, definition: habitat}});
    let finishLabels;
    let labelReads = 0;
    h.api.getHabitatEarthEngineOptions = () => {
        labelReads++;
        return new Promise(resolve => { finishLabels = resolve; });
    };
    const summary = () => h.view.run.inputsBody.children[0].children.map(child => child.textContent);
    await h.controller.showRun("1".repeat(32));
    assert.ok(summary().includes("d25, d35"));
    assert.ok(summary().includes("d03"));
    finishLabels(earthEngineOptions); await settle();
    assert.ok(summary().includes("Growing season climate, Landform class"));
    assert.ok(summary().includes("NDVI median"));

    saved.inputs.stack.predictorBands = ["d20", "d35"];
    saved.inputs.stack.responseBands = ["retired_observation"];
    await h.controller.showRun("1".repeat(32));
    assert.ok(summary().includes("Annual precipitation, Landform class"));
    assert.ok(!summary().includes("Growing season climate, Landform class"));
    assert.ok(summary().includes("retired_observation"));
    assert.equal(labelReads, 1);
});

test("optional dataset label failures and obsolete reads leave saved inputs and navigation intact", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const saved = captureModelSubmission(h.controller.state.draft, "saved-datasets");
    h.api.readModelInvocation = async () => ({...structuredClone(saved), model: {...habitat, definition: habitat}});
    h.api.getHabitatEarthEngineOptions = async () => { throw new Error("Metadata unavailable"); };
    await h.controller.showRun("1".repeat(32)); await settle();
    assert.equal(h.controller.state.invocationError, "");
    assert.equal(h.controller.state.error, "");
    assert.ok(h.view.run.inputsBody.children[0].children.some(child => child.textContent === "d04, d02, d03"));

    let finishLabels;
    h.api.getHabitatEarthEngineOptions = () => new Promise(resolve => { finishLabels = resolve; });
    await h.controller.showRun("1".repeat(32));
    h.controller.navigate("library");
    finishLabels(earthEngineOptions); await settle();
    assert.equal(h.controller.state.page, "library");
    assert.equal(h.controller.state.habitatDatasetLabels, null);
});

test("historical Habitat runs remain readable but cannot be duplicated against a changed recipe", async t => {
    for (const [digest, parameters] of [["b".repeat(64), {family: "lasso"}], ["c".repeat(64), {}]]) {
        const h = await fixture(); t.after(() => h.controller.destroy());
        await choosePreparationSelection(h);
        await chooseVector(h, "references", h.context.vectors[0], "North");
        h.api.readModelInvocation = async () => {
            const saved = structuredClone(h.requests[0]);
            delete saved.inputs.stack.predictorBands; delete saved.inputs.stack.responseBands;
            const definition = structuredClone(habitat);
            if (!parameters.family) {
                definition.parameters = {}; definition.steps[0].parameters = {};
            }
            return {...saved, parameters, model: {...saved.model, definitionSha256: digest, definition}};
        };
        await h.controller.submit();
        assert.equal(h.controller.state.invocation.model.definitionSha256, digest);
        const summary = h.view.run.inputsBody.children[0].children.map(child => child.textContent);
        assert.equal(summary.filter(text => text === "All configured bands").length, 2);
        await h.controller.duplicateRun();
        assert.equal(h.controller.state.page, "run");
        assert.match(h.controller.state.error, /not available in setup/);
    }
});

test("an empty response selection stays empty on refresh and prevents submission with useful guidance", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const stack = h.view.setup.inputs.stack;
    for (const controls of stack.bandGroups.response.controls.values()) setCheckbox(controls.checkbox, false);
    h.view.setup.inputs.stack.retry.dispatchEvent(new Event("click")); await settle();
    assert.deepEqual(h.controller.state.draft.inputs.stack.responseBands, []);
    assert.equal(h.view.setup.run.disabled, true);
    assert.equal(stack.status.textContent, "Select at least one observed response band.");
    assert.equal(stack.bandGroups.response.summary.textContent, "Observed response bands · 0 selected");
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "empty-responses"), /at least one observed response band/);
    setCheckbox(stack.bandGroups.response.controls.get("d03").checkbox, true); await settle();
    assert.equal(h.view.setup.run.disabled, false);
});

test("Earth Engine runs use the recipe grid and preserve mask resampling through duplication", async () => {
    const h = await fixture(), inputs = h.view.setup.inputs;
    await choosePreparationSelection(h);
    edit(inputs.references.source, `raster:${modelSourceKey(h.context.rasters[3])}`);
    edit(inputs.habitat_mask.source, modelSourceKey(h.context.rasters[4]));
    await settle();
    assert.equal(h.view.setup.fields.querySelectorAll("select").some(node => node.id === "models-preparation-projection"), false);
    edit(inputs.habitat_mask.resampling, "mode");
    await h.controller.submit();
    assert.deepEqual(h.requests[0].inputs.preparation, {resampling: {reference_mask: "nearest", habitat_mask: "mode"}});
    const saved = h.view.run.inputsBody.children[0].children.map(child => child.textContent);
    assert.ok(saved.includes("EPSG:6933 · pixel size 500 × 500 · origin 0, 0"));
    assert.ok(saved.includes("Reference raster resampling")); assert.ok(saved.includes("Most common value (mode)"));
    await h.controller.duplicateRun(); await settle();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "auto-masks").inputs, h.requests[0].inputs);
    h.controller.destroy();
});

test("Habitat saved grid descriptions use the captured recipe rather than the current library", async t => {
    const h = await fixture();
    t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    await chooseVector(h, "references", h.context.vectors[1], "South");
    await h.controller.submit();
    const saved = structuredClone(h.controller.state.invocation);
    saved.model.definition.steps[0].inputs.settings.value.output_grid = {
        crs: "EPSG:6933", pixel_size: [125, 250], origin: [7, 11],
    };
    h.controller.state.invocation = saved;
    h.controller.render();
    const descriptions = h.view.run.inputsBody.children[0].children.map(child => child.textContent);
    assert.ok(descriptions.includes("EPSG:6933 · pixel size 125 × 250 · origin 7, 11"));
    assert.equal(descriptions.includes("EPSG:6933 · pixel size 500 × 500 · origin 0, 0"), false);
    assert.deepEqual(h.controller.state.library.find(recipe => recipe.id === habitat.id).steps[0].inputs.settings.value.output_grid.pixel_size, [500, 500]);
});

test("Switching Habitat input sources preserves manual rows without showing grid controls", async () => {
    const h = await fixture();
    chooseStack(h);
    edit(h.view.setup.inputs.stack.predictors[0].resampling, "bilinear");
    const rows = structuredClone(h.controller.state.draft.inputs.stack.predictors);
    edit(h.view.setup.inputs.stack.source, "earthEngine");
    await settle();
    assert.deepEqual(h.controller.state.draft.inputs.stack.predictors, rows);
    edit(h.view.setup.inputs.stack.source, "manual"); await settle();
    assert.equal(h.view.setup.inputs.stack.manual.disabled, false);
    assert.equal(h.view.setup.inputs.stack.automatic.disabled, true);
    assert.deepEqual(h.controller.state.draft.inputs.stack.predictors, rows);
    assert.equal(h.view.setup.inputs.stack.categorical.value, "habitat_type");
    assert.equal(h.view.setup.fields.querySelectorAll("legend").some(node => node.textContent === "Raster preparation"), false);
    h.controller.destroy();
});

test("Earth Engine configuration errors can be retried without blocking manual setup", async () => {
    const h = await fixture();
    h.api.getHabitatEarthEngineOptions = async () => { throw new Error("Service unavailable"); };
    h.controller.chooseModel(habitat); await settle(); chooseStack(h);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    assert.equal(h.view.setup.run.disabled, false);
    const stack = h.view.setup.inputs.stack;
    edit(stack.source, "earthEngine");
    assert.equal(h.view.setup.run.disabled, true);
    assert.match(stack.acquisitionStatus.textContent, /Service unavailable/);
    assert.equal(stack.retry.hidden, false);
    h.api.getHabitatEarthEngineOptions = async () => structuredClone(earthEngineOptions);
    stack.retry.dispatchEvent(new Event("click")); await settle();
    await choosePreparationSelection(h);
    assert.equal(stack.year.value, "2018"); assert.equal(h.view.setup.run.disabled, false);
    h.controller.destroy();
});

test("Late Habitat options preserve a chosen custom stack and cannot replace another model draft", async () => {
    const h = await fixture();
    let complete, requestedSignal;
    h.api.getHabitatEarthEngineOptions = signal => new Promise(resolve => { complete = resolve; requestedSignal = signal; });
    h.controller.chooseModel(habitat);
    chooseStack(h);
    const predictors = structuredClone(h.controller.state.draft.inputs.stack.predictors);
    complete(structuredClone(earthEngineOptions)); await settle();
    assert.equal(h.controller.state.draft.inputs.stack.kind, "manual");
    assert.deepEqual(h.controller.state.draft.inputs.stack.predictors, predictors);
    assert.equal(h.view.setup.inputs.stack.manual.hidden, false);
    h.controller.chooseModel(habitat);
    const abandoned = h.controller.state.draft;
    h.controller.chooseModel(model);
    assert.equal(requestedSignal.aborted, true, "replacing the draft cancels the model-owned options request");
    const current = h.controller.state.draft;
    complete(structuredClone(earthEngineOptions)); await settle();
    assert.equal(h.controller.state.draft, current);
    assert.equal(abandoned.inputs.stack.configuration, null);
    assert.equal(h.requests.length, 0);
    h.controller.destroy();
});


test("reference choices switch between polygons and rasters without combining sources or accepting stale selections", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy()); chooseStack(h);
    const references = h.view.setup.inputs.references;
    const vector = h.context.vectors[0], raster = h.context.rasters[3];
    const options = references.source.querySelectorAll("option");
    const vectorOption = options.find(option => option.value === `vector:${vector.key}`);
    const rasterOption = options.find(option => option.value === `raster:${modelSourceKey(raster)}`);
    assert.ok(vectorOption.parentElement === rasterOption.parentElement, "Catalog vectors and rasters share one Map layers group");
    assert.equal(Boolean(references.source.multiple), false);
    edit(h.view.setup.inputs.habitat_mask.source, modelSourceKey(h.context.rasters[4]));
    await chooseVector(h, "references", vector, "North");
    const polygonInputs = captureModelSubmission(h.controller.state.draft, "polygon-reference").inputs;
    assert.equal(polygonInputs.references.kind, "vector");
    assert.equal(references.maskGroup.hidden, true);
    assert.equal(references.vectorGroup.hidden, false);

    edit(references.source, `raster:${modelSourceKey(raster)}`); await settle();
    const rasterInputs = captureModelSubmission(h.controller.state.draft, "raster-reference").inputs;
    assert.deepEqual(rasterInputs.references, {kind: "raster", source: {collectionId: raster.collectionId, itemId: raster.itemId}});
    assert.equal(references.maskGroup.hidden, false);
    assert.equal(references.vectorGroup.hidden, true);
    assert.equal(references.choiceHint.hidden, false);
    assert.deepEqual(rasterInputs.habitat_mask, polygonInputs.habitat_mask);

    const prepareVector = h.controller.prepareVector;
    let finishSelection, selectionSignal, pendingSource;
    h.controller.prepareVector = (source, signal) => new Promise(resolve => {
        pendingSource = source; selectionSignal = signal; finishSelection = resolve;
    });
    edit(references.source, `vector:${vector.key}`);
    assert.equal(h.view.setup.run.disabled, true);
    edit(references.source, `raster:${modelSourceKey(raster)}`);
    assert.equal(selectionSignal.aborted, true);
    finishSelection(await prepareVector(pendingSource)); await settle();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "after-stale-selection").inputs.references, rasterInputs.references);
    assert.equal(references.source.value, `raster:${modelSourceKey(raster)}`);
    assert.equal(references.vectorGroup.hidden, true);

    h.controller.prepareVector = prepareVector;
    edit(references.source, `vector:${vector.key}`); await settle();
    const restored = captureModelSubmission(h.controller.state.draft, "restored-polygon-reference").inputs;
    assert.deepEqual(restored.references, polygonInputs.references);
    assert.equal(restored.preparation.resampling.reference_mask, undefined);
    assert.deepEqual(restored.habitat_mask, polygonInputs.habitat_mask);
    assert.equal(references.maskGroup.hidden, true);
    assert.equal(references.vectorGroup.hidden, false);
    assert.equal(references.choiceHint.hidden, false);
});

test("direct spatial choices retain opaque view identity, independent filters and captured areas", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy()); chooseStack(h);
    const first = h.context.vectors[0], second = {...structuredClone(first),
        key: 'retained:view:raster:["basins"]:2', label: "Catalog basins · second view"};
    second.filter.rules[0].value = "South";
    h.context.vectors.push(second); h.controller.refreshMapLayers();
    const controls = h.view.setup.inputs, areaSource = controls.area.source, referenceSource = controls.references.source;
    assert.equal(controls.references.group.contains(referenceSource), true);
    assert.equal(controls.references.group.contains(controls.references.filterHost), true);
    assert.equal(controls.references.group.querySelectorAll("label").filter(label => label.textContent === "Reference sites").length, 1);
    assert.equal(controls.area.source.querySelectorAll("option").some(option => option.value.startsWith("raster:")), false);
    referenceSource.focus();
    edit(areaSource, `vector:${first.key}`); edit(referenceSource, `vector:${second.key}`); await settle();
    assert.equal(h.controller.state.draft.inputs.area.vectorKey, first.key);
    assert.equal(h.controller.state.draft.inputs.references.vectorKey, second.key);
    assert.equal(h.doc.activeElement, referenceSource);
    assert.match(controls.area.filterDescription.textContent, /North/);
    assert.match(controls.references.filterDescription.textContent, /South/);
    assert.equal(controls.references.resampling, undefined);
    await h.controller.openVectorFilter("references");
    const filter = structuredClone(second.filter); filter.rules[0].value = "West";
    await h.filters.at(-1).apply(filter); h.filters.at(-1).complete(); await settle();
    assert.equal(h.context.vectors[0].filter.rules[0].value, "North");
    assert.equal(h.context.vectors[2].filter.rules[0].value, "West");
    assert.equal(h.controller.state.draft.inputs.area.area.selection.filter.rules[0].value, "North");
    assert.equal(h.controller.state.draft.inputs.references.area.selection.filter.rules[0].value, "West");
    assert.equal(h.requests.length, 0);
    await h.controller.submit(); await h.controller.duplicateRun();
    const captured = structuredClone(h.requests[0].inputs);
    assert.equal(h.view.setup.inputs.references.source.value, "captured");
    h.context.vectors[2].filter.rules[0].value = "East"; h.controller.refreshMapLayers(); await settle();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "fixed-areas").inputs, captured);
    edit(h.view.setup.inputs.references.source, `vector:${second.key}`); await settle();
    assert.equal(h.controller.state.draft.inputs.references.area.selection.filter.rules[0].value, "East");
    assert.deepEqual(h.controller.state.draft.inputs.area.area, captured.area);
    edit(h.view.setup.inputs.references.source, "");
    assert.equal(h.controller.state.draft.inputs.references.area, null);
    assert.equal(h.view.setup.inputs.references.source.value, "");
    assert.equal(h.view.setup.inputs.references.selectionCard.hidden, true);
    assert.equal(h.view.setup.inputs.references.resampling, undefined);
    assert.equal(h.view.setup.run.disabled, true);
    assert.deepEqual(h.requests[0].inputs, captured);
});

/** Supply a committed annotation snapshot with one polygon matching the map filter.
 * @param {string} label Layer name displayed by the chooser.
 * @param {number} west Left edge of its matched polygon.
 * @return {Object} Editor target containing three committed polygons and a text filter.
 */
function drawnPolygonLayer(label, west) {
    return {key: `local:annotation:${label}`, label, filter: {enabled: true, match: "all", rules: [{field: "note", operator: "eq", value: "use"}]},
        polygons: [0, 1, 2].map(i => ({id: `shape-${i}`, name: `${label} ${i}`, note: i ? "omit" : "use",
            vertices: [[west + i, 0], [west + i + 1, 0], [west + i, 1]]}))};
}

test("manual Ecosystem inputs select filtered drawn layers and capture them together at Run", async t => {
    const study = drawnPolygonLayer("Study", 0), references = drawnPolygonLayer("Forest", 2);
    const h = await fixture({drawings: [study, references]}); t.after(() => h.controller.destroy()); chooseStack(h); await settle();
    const {area, references: sites} = h.view.setup.inputs;
    edit(area.source, `vector:${study.key}`); edit(sites.source, `vector:${references.key}`);
    assert.equal(area.source.value, `vector:${study.key}`);
    assert.equal(sites.source.value, `vector:${references.key}`);
    assert.equal(sites.selectedCount.textContent, "1 of 3 features selected");
    assert.match(sites.filterDescription.textContent, /note equals/);
    assert.equal(sites.editFilter.hidden, false);
    assert.equal(sites.resampling, undefined);
    assert.equal(h.view.setup.run.disabled, false);
    assert.deepEqual(h.uploads, []);

    h.context.drawings = [study]; h.controller.refreshMapLayers();
    assert.equal(sites.source.value, "");
    assert.equal(area.source.value, `vector:${study.key}`);
    h.context.drawings.push({...references, polygons: references.polygons.map(polygon => ({...polygon, note: "omit"}))}); h.controller.refreshMapLayers();
    edit(sites.source, `vector:${references.key}`);
    assert.equal(sites.selectedCount.textContent, "0 of 3 features selected");
    assert.match(sites.vectorStatus.textContent, /No features match/);
    assert.equal(h.view.setup.run.disabled, true);
    await h.controller.submit();
    assert.deepEqual(h.uploads, [], "an invalid second choice is checked before uploading the first");

    h.context.drawings[1] = references;
    const captured = exportAnnotationGeoJSON({name: references.label, polygons: references.polygons});
    let finishUpload;
    const firstUpload = new Promise(resolve => { finishUpload = resolve; });
    const upload = h.api.captureVectorInput;
    h.api.captureVectorInput = async polygons => {
        const reply = await upload(polygons);
        if (h.uploads.length === 1) await firstUpload;
        return reply;
    };
    const submitting = h.controller.submit();
    assert.equal(h.uploads.length, 1);
    references.polygons[0].vertices[1][0] += 0.5;
    finishUpload(); await submitting;
    assert.deepEqual(h.uploads[1].collection, captured, "both choices were copied before the first upload");
    assert.deepEqual(h.requests[0].inputs.area, {kind: "catalogSelection", selection: {kind: "capturedVector", reference: h.uploads[0].reference, layerName: "features", filter: study.filter}});
    assert.deepEqual(h.requests[0].inputs.references, {kind: "vector", selection: {kind: "capturedVector", reference: h.uploads[1].reference, layerName: "features", filter: references.filter}});
    assert.deepEqual(h.released, h.uploads.map(upload => upload.reference.id));

    h.controller.chooseModel(model);
    assert.equal(h.view.setup.inputs.area.source.querySelectorAll("optgroup").some(group => group.label === "Drawn polygons"), true);
});

test("one drawn layer used for both inputs uploads once and duplication keeps the exact accepted reference", async t => {
    const layer = drawnPolygonLayer("Forest", 2);
    const h = await fixture({drawings: [layer]}); t.after(() => h.controller.destroy()); chooseStack(h); await settle();
    for (const name of ["area", "references"]) edit(h.view.setup.inputs[name].source, `vector:${layer.key}`);
    assert.match(h.view.setup.inputs.references.sourceOrigin.textContent, /server.*names and notes/);
    let accept;
    h.api.submitModelRun = request => { h.requests.push(request); return new Promise(resolve => { accept = resolve; }); };
    const submitting = h.controller.submit();
    assert.equal(h.view.setup.run.textContent, "Saving drawn polygons…");
    await settle();
    assert.equal(h.view.elements["recovery-message"].textContent, "Starting run “Ecosystem Condition”…");
    accept(job({model: habitat})); await submitting;
    assert.equal(h.uploads.length, 1);
    assert.deepEqual(h.requests[0].inputs.area.selection, h.requests[0].inputs.references.selection);
    h.context.drawings = [];
    await h.controller.duplicateRun();
    assert.equal(h.view.setup.inputs.area.source.value, "captured");
    assert.equal(h.view.setup.inputs.references.source.value, "captured");
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "duplicate").inputs, h.requests[0].inputs);
    h.api.submitModelRun = async request => {
        h.requests.push(request);
        throw new ProcessingRequestError("This calculation area expired or is unavailable. Select the layer again.", 409);
    };
    await h.controller.submit();
    assert.deepEqual(h.requests[1].inputs, h.requests[0].inputs);
    assert.equal(h.uploads.length, 1);
    assert.deepEqual(h.released, [h.uploads[0].reference.id], "only the original submission owns a device attachment");
    assert.match(h.controller.state.error, /Select the layer again/);
    assert.equal(h.controller.state.pending, null);
});

for (const obsolete of [false, true]) test(`drawn polygon preparation releases partial uploads when ${obsolete ? "setup changes" : "the second upload fails"}`, async t => {
    const study = drawnPolygonLayer("Study", 0), references = drawnPolygonLayer("Forest", 2);
    const h = await fixture({drawings: [study, references]}); t.after(() => h.controller.destroy()); chooseStack(h); await settle();
    edit(h.view.setup.inputs.area.source, `vector:${study.key}`);
    edit(h.view.setup.inputs.references.source, `vector:${references.key}`);
    let finishUpload;
    const firstUpload = new Promise(resolve => { finishUpload = resolve; });
    const upload = h.api.captureVectorInput;
    h.api.captureVectorInput = async polygons => {
        if (h.uploads.length) throw new Error("Could not upload the second layer");
        const reply = await upload(polygons); await firstUpload; return reply;
    };
    const submitting = h.controller.submit();
    if (obsolete) h.controller.chooseModel(habitat);
    finishUpload(); await submitting;
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.released, [h.uploads[0].reference.id]);
    assert.equal(h.controller.state.pending, null);
    if (obsolete) assert.equal(h.controller.state.error, "");
    else assert.match(h.controller.state.error, /Could not upload the second layer/);
});

test("uncertain admission retries the captured drawn references and releases them on definite rejection", async t => {
    const layer = drawnPolygonLayer("Forest", 2);
    const h = await fixture({drawings: [layer]}); t.after(() => h.controller.destroy()); chooseStack(h); await settle();
    for (const name of ["area", "references"]) edit(h.view.setup.inputs[name].source, `vector:${layer.key}`);
    h.api.submitModelRun = async request => {
        h.requests.push(request);
        if (h.requests.length === 1) throw new TypeError("Connection lost");
        throw new ProcessingRequestError("Invalid reference sites", 422);
    };
    await h.controller.submit();
    assert.deepEqual(h.controller.state.pending, h.requests[0]);
    assert.deepEqual(h.released, []);
    h.context.drawings = [];
    await h.controller.submit(true);
    assert.deepEqual(h.requests[1], h.requests[0]);
    assert.equal(h.uploads.length, 1);
    assert.deepEqual(h.released, [h.uploads[0].reference.id]);
    assert.equal(h.controller.state.pending, null);
});

test("an expired selected reference output stays identified and explained by the direct chooser", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy()); chooseStack(h);
    const parentId = "2".repeat(32), artifacts = fileManifest(); artifacts.jobId = parentId;
    const parent = job({jobId: parentId, status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    h.context.rasters.push(runRasterLayer(parent));
    h.controller.rememberRun(parent); h.controller.refreshMapLayers();
    const source = h.controller.state.draft.sources.find(value => value.kind === "runArtifact");
    const references = h.view.setup.inputs.references;
    edit(references.source, `raster:${modelSourceKey(source)}`); await settle();
    assert.equal(h.view.setup.run.disabled, false);
    h.controller.rememberRun({...parent, status: "expired", updatedAt: "2026-10-09T00:00:00Z",
        artifacts: {...artifacts, availability: "unavailable", files: []}});
    h.controller.refreshMapLayers();
    assert.equal(references.source.value, `raster:${modelSourceKey(source)}`);
    const option = references.source.querySelectorAll("option").find(value => value.value === references.source.value);
    assert.equal(option.disabled, true); assert.match(option.textContent, /unavailable/);
    assert.equal(references.maskGroup.hidden, false); assert.match(references.rasterReason.textContent, /no longer available/);
    assert.ok(references.source.getAttribute("aria-describedby").split(" ").includes(references.rasterReason.id));
    assert.equal(h.view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "expired-source"), /available|expired/i);
    assert.equal(h.requests.length, 0);
});


test("Run immediately identifies the prepared area and year through rejection, correction and acceptance", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    let now = 8000;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({apis: ["setInterval"]});
    await chooseVector(h, "references", h.context.vectors[0], "North");
    await choosePreparationSelection(h, 1);
    edit(h.view.setup.inputs.stack.year, "2019"); await settle();
    let accept, reject;
    h.api.submitModelRun = request => {
        h.requests.push(request);
        return new Promise((resolve, fail) => { accept = resolve; reject = fail; });
    };
    const run = h.view.setup.run, status = h.view.elements["recovery-message"];
    const areaLabel = h.view.setup.inputs.area.preparationSelection.source.children[2].textContent;
    h.view.setup.form.dispatchEvent(new Event("submit", {cancelable: true}));
    assert.equal(run.textContent, "Checking prepared inputs…");
    assert.equal(status.textContent, `Checking prepared inputs for ${areaLabel} (assessment year 2019)…`);
    assert.equal(run.disabled, true);
    const elapsed = h.view.elements["submission-elapsed"];
    assert.equal(elapsed.hidden, false);
    assert.equal(elapsed.textContent, "");
    now += 6500; t.mock.timers.tick(1000);
    assert.equal(elapsed.textContent, "6 sec");
    h.controller.setActive(false);
    now += 60000; t.mock.timers.tick(1000);
    assert.equal(elapsed.hidden, true); assert.equal(elapsed.textContent, "6 sec");
    h.controller.setActive(true);
    assert.equal(elapsed.textContent, "1 min 6 sec");
    assert.equal(h.controller.state.runs.length, 0);
    reject(new ProcessingRequestError("Prepared inputs are unavailable for this area and year.", 409)); await settle();
    assert.equal(h.view.elements.error.textContent, "Prepared inputs are unavailable for this area and year.");
    assert.equal(elapsed.hidden, true); assert.equal(status.textContent, "");
    assert.equal(run.disabled, false); assert.equal(h.view.elements.recover.hidden, true);
    await choosePreparationSelection(h, 0);
    h.view.setup.form.dispatchEvent(new Event("submit", {cancelable: true}));
    assert.match(status.textContent, /BASIN equals "North"/);
    assert.equal(elapsed.textContent, "");
    accept(job({model: habitat})); await settle();
    assert.equal(h.controller.state.page, "run");
    assert.equal(h.view.run.status.textContent, "Queued");
    assert.equal(status.textContent, ""); assert.equal(elapsed.hidden, true);
    assert.equal(h.controller.state.runs.length, 1);
    assert.notEqual(h.requests[0].requestId, h.requests[1].requestId);
});

test("prepared-input recovery confirms the saved request when the first acceptance reply was lost", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await chooseVector(h, "references", h.context.vectors[0], "North");
    await choosePreparationSelection(h);
    const accepted = new Map(); let finishRetry;
    h.api.submitModelRun = async request => {
        h.requests.push(structuredClone(request));
        if (accepted.has(request.requestId)) {
            await new Promise(resolve => { finishRetry = resolve; });
            return accepted.get(request.requestId);
        }
        accepted.set(request.requestId, job({model: habitat}));
        throw new TypeError("Connection lost");
    };
    h.view.setup.form.dispatchEvent(new Event("submit", {cancelable: true})); await settle();
    const retry = h.view.elements.recover;
    assert.equal(retry.hidden, false);
    retry.dispatchEvent(new Event("click")); retry.dispatchEvent(new Event("click"));
    assert.equal(h.view.elements["recovery-message"].textContent, "Confirming whether “Ecosystem Condition” started…");
    assert.equal(h.requests.length, 2);
    finishRetry(); await settle();
    assert.deepEqual(h.requests[1], h.requests[0]);
    assert.equal(accepted.size, 1);
    assert.equal(h.controller.state.runs.length, 1);
    assert.equal(h.controller.state.selectedRun, accepted.get(h.requests[0].requestId).jobId);
    assert.equal(h.view.run.status.textContent, "Queued");
    assert.equal(h.view.elements["submission-elapsed"].hidden, true);
});

test("Earth Engine preparation selections are independent of Map layers, manual area choices and reference filters", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    chooseStack(h);
    await chooseVector(h, "area", h.context.vectors[0], "South");
    const manual = structuredClone(h.controller.state.draft.inputs.area);
    await chooseVector(h, "references", h.context.vectors[1], "North");
    edit(h.view.setup.inputs.stack.source, "earthEngine");
    await choosePreparationSelection(h, 1);
    const controls = h.view.setup.inputs.area;
    assert.equal(controls.group.hidden, true);
    assert.equal(controls.source.disabled, true);
    assert.deepEqual(controls.preparationSelection.source.children.map(option => option.value), ["", "0", "1"]);
    assert.deepEqual(h.controller.state.draft.inputs.area.area, manual.area);
    edit(h.view.setup.inputs.stack.source, "manual");
    assert.deepEqual(h.controller.state.draft.inputs.area.area, manual.area);
    edit(h.view.setup.inputs.stack.source, "earthEngine"); await settle();
    h.context.vectors = [h.context.vectors[1]];
    h.context.area = {kind: "selectedArea", selectedBounds: {west: 9, south: 9, east: 10, north: 10}};
    h.controller.refreshMapLayers(); h.controller.refreshMapArea();
    const captured = captureModelSubmission(h.controller.state.draft, "independent");
    assert.deepEqual(captured.inputs.area, {kind: "catalogSelection", selection: preparationSelections[1]});
    assert.equal(captured.inputs.references.selection.uploadId, h.context.vectors[0].uploadId);
    assert.equal(captured.inputs.references.selection.filter.rules[0].value, "North");
    assert.equal(h.view.setup.run.disabled, false);
    edit(h.view.setup.inputs.stack.source, "manual");
    assert.equal(controls.preparationSelection.root.hidden, true);
    assert.equal(controls.source.disabled, false);
    assert.equal(h.controller.state.draft.inputs.area.area, null, "Removing the manual source retains its existing unavailability behavior");
    assert.deepEqual(h.controller.state.draft.setupState.selectedSelection, preparationSelections[1]);
});

for (const cachedTiles of [0, 2, 4]) test("preparation selection with " + cachedTiles + " cached tiles has explicit readiness", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    h.api.getHabitatPreparationCoverage = async (_selection, year) => ({year, requiredTiles: 4, cachedTiles, missingTiles: 4 - cachedTiles});
    await chooseVector(h, "references", h.context.vectors[0], "North");
    await choosePreparationSelection(h);
    const controls = h.view.setup.inputs.area.preparationSelection;
    assert.equal(controls.status.getAttribute("role"), "status");
    assert.equal(controls.status.hidden, false);
    assert.equal(controls.source.getAttribute("aria-describedby"), controls.status.id);
    assert.equal(h.view.setup.run.disabled, cachedTiles !== 4);
    assert.match(controls.status.textContent, cachedTiles === 4 ? /All required inputs are available/ : new RegExp(`missing for ${4-cachedTiles} of 4 tiles`));
    if (cachedTiles !== 4) return;
    await h.controller.submit(); assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0].inputs.area, {kind: "catalogSelection", selection: preparationSelections[0]});
});

test("map a response from its dataset row and show local preparation progress", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    const preview = {...model, id: "habitat-input-map", inputs: {variable: {type: "habitat_input_map", label: "Input"}}};
    h.api.discoverModels = async () => [habitat, preview];
    const stack = h.view.setup.inputs.stack;
    let coveredBands;
    h.api.getHabitatPreparationCoverage = async (_area, year, _signal, _interpolation, bands) => {
        coveredBands = bands;
        return {year, requiredTiles: 4, cachedTiles: 0, missingTiles: 4};
    };
    await choosePreparationSelection(h);
    assert.equal(h.view.setup.run.disabled, true, "a fit still needs reference sites");
    const row = stack.bandGroups.response.controls.get("d03").map;
    assert.equal(row.add.disabled, false);
    setCheckbox(stack.bandGroups.response.controls.get("d03").checkbox, false);
    assert.equal(stack.bandGroups.response.controls.get("d02").checkbox.checked, true);
    assert.deepEqual(coveredBands, ["d20", "d25", "d26", "d35", "d04", "d02"]);
    h.api.submitModelRun = async request => { h.requests.push(request); return job({model: preview, jobId: "2".repeat(32)}); };
    row.add.dispatchEvent(new Event("click")); await settle();
    assert.match(h.requests[0].label, /NDVI median/);
    const variable = h.requests[0].inputs.variable;
    assert.deepEqual(variable, {selection: preparationSelections[0], year: 2018, interpolation: {},
        grid: habitat.steps[0].inputs.settings.value.output_grid, band: "d03"});
    assert.equal(h.controller.state.page, "setup");
    assert.equal(row.add.disabled, true);
    h.controller.rememberRun(job({model: preview, jobId: "2".repeat(32), status: "running",
        progress: {description: "Preparing input tiles", completed: 2, total: 4, unit: "tiles"}}));
    h.controller.render();
    assert.equal(row.progress.hidden, false);
    assert.equal(row.progress.value, 2);
    assert.equal(row.progress.max, 4);
    assert.match(row.status.textContent, /2 of 4 tiles/);
    const maps = fileManifest();
    maps.files[0].name = "input_map";
    h.controller.rememberRun(job({model: preview, jobId: "2".repeat(32), status: "ready", artifacts: maps}));
    await settle();
    assert.deepEqual(h.shownFiles, [maps.files[0].artifactId]);
});

test("map a predictor using the input settings and area recorded by a completed fit", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    const preview = {...model, id: "habitat-input-map", inputs: {variable: {type: "habitat_input_map", label: "Input"}}};
    h.api.discoverModels = async () => [habitat, preview];
    h.api.submitModelRun = async request => { h.requests.push(request); return job({model: preview, jobId: "2".repeat(32)}); };
    const local = {...habitat, id: "local-habitat-fit"};
    h.api.discoverModels = async () => [habitat, local, preview];
    await h.controller.loadLibrary();
    h.controller.setAllowedModelIds([local.id]);
    const digest = "c".repeat(64), artifacts = fileManifest();
    h.api.getJob = async () => job({model: local, status: "ready", expiresAt: artifacts.expiresAt, artifacts,
        result: {...clipResult, inputMaps: {configurationSha256: digest, bands: {d20: "Annual precipitation"}}}});
    h.api.readModelInvocation = async () => ({model: {...local, definition: local}, parameters: {family: "ridge"},
        inputs: {area: {kind: "catalogSelection", selection: preparationSelections[1]}, stack: {kind: "earthEngine", year: 2017, interpolation: {era5_daily: "nearest"}},
            references: {kind: "raster", source: h.context.rasters[3]}, habitat_mask: null, preparation: {resampling: {reference_mask: "nearest"}}}});
    await h.controller.showRun(artifacts.jobId);
    assert.equal(h.view.run.inputMapHost.hidden, false);
    h.controller.setAllowedModelIds([habitat.id]);
    assert.equal(h.view.run.inputMapHost.hidden, true);
    assert.equal(h.requests.length, 0);
    h.controller.setAllowedModelIds([local.id]);
    const saved = h.view.run.inputMap;
    assert.equal(saved.root.hidden, false);
    assert.deepEqual(saved.variable.children.map(option => option.textContent), ["Annual precipitation"]);
    saved.add.dispatchEvent(new Event("click")); await settle();
    assert.deepEqual(h.requests[0].inputs.variable, {selection: preparationSelections[1], year: 2017,
        grid: habitat.steps[0].inputs.settings.value.output_grid, interpolation: {era5_daily: "nearest"},
        configurationSha256: digest, band: "d20"});
    const maps = fileManifest();
    maps.files[0].name = "input_map";
    h.controller.rememberRun(job({model: preview, jobId: "2".repeat(32), status: "ready", artifacts: maps}));
    await settle();
    assert.deepEqual(h.shownFiles, [maps.files[0].artifactId]);
});

test("coverage is checked automatically for the chosen year and area, including after reselection", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await chooseVector(h, "references", h.context.vectors[0], "North");
    const pending = [];
    h.api.getHabitatPreparationCoverage = (selection, year, signal) => new Promise((resolve, reject) => pending.push({selection, year, signal, resolve, reject}));
    await choosePreparationSelection(h);
    assert.equal(h.view.setup.run.disabled, true);
    edit(h.view.setup.inputs.stack.year, "2017");
    assert.equal(pending[0].signal.aborted, true);
    pending[1].resolve({year: 2017, requiredTiles: 4, cachedTiles: 0, missingTiles: 4}); await settle();
    pending[0].resolve({year: 2018, requiredTiles: 4, cachedTiles: 4, missingTiles: 0}); await settle();
    assert.equal(h.controller.state.draft.setupState.coverage.year, 2017);
    assert.equal(h.view.setup.run.disabled, true);
    await choosePreparationSelection(h, 1);
    pending[2].reject(new Error("Connection interrupted")); await settle();
    assert.match(h.view.setup.inputs.area.preparationSelection.status.textContent, /check prepared inputs.*Connection interrupted/);
    assert.equal(h.view.setup.run.disabled, true);
    await choosePreparationSelection(h, null);
    await choosePreparationSelection(h, 1);
    assert.deepEqual(pending[3].selection, preparationSelections[1]);
    pending[3].resolve({year: 2017, requiredTiles: 4, cachedTiles: 2, missingTiles: 2}); await settle();
    assert.equal(h.view.setup.run.disabled, true);
    await choosePreparationSelection(h, 0);
    edit(h.view.setup.inputs.stack.source, "manual");
    assert.equal(pending[4].signal.aborted, true);
    pending[4].resolve({year: 2017, requiredTiles: 4, cachedTiles: 4, missingTiles: 0}); await settle();
    assert.equal(h.controller.state.draft.setupState.coverage, null);
});

test("area loading errors and empty lists allow manual setup and reopening the model loads its areas", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    h.api.getHabitatPreparationSelections = async () => { throw new Error("Offline"); };
    h.controller.chooseModel(habitat); await settle();
    let controls = h.view.setup.inputs.area.preparationSelection;
    assert.match(controls.status.textContent, /Offline/);
    assert.equal(controls.source.disabled, true);
    chooseStack(h); await chooseVector(h, "references", h.context.vectors[0], "North");
    assert.equal(h.view.setup.run.disabled, false);
    h.api.getHabitatPreparationSelections = async () => ({selections: []});
    edit(h.view.setup.inputs.stack.source, "earthEngine"); await settle();
    assert.match(controls.status.textContent, /No areas have prepared inputs.*administrator/);
    assert.equal(h.view.setup.run.disabled, true);
    h.api.getHabitatPreparationSelections = async () => ({selections: structuredClone(preparationSelections)});
    h.controller.chooseModel(habitat); await settle();
    controls = h.view.setup.inputs.area.preparationSelection;
    assert.equal(controls.source.disabled, false); assert.equal(controls.source.value, "");
    await chooseVector(h, "references", h.context.vectors[0], "North");
    await choosePreparationSelection(h); assert.equal(h.view.setup.run.disabled, false);
});

test("late preparation-selection replies cannot restore an abandoned model or destroyed controller", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    const pending = [];
    h.api.getHabitatPreparationSelections = signal => new Promise(resolve => pending.push({signal, resolve}));
    h.controller.chooseModel(habitat);
    const abandoned = h.controller.state.draft;
    assert.equal(h.view.setup.inputs.area.preparationSelection.source.disabled, true);
    h.controller.chooseModel(model);
    assert.equal(pending[0].signal.aborted, true);
    pending[0].resolve({selections: structuredClone(preparationSelections)}); await settle();
    assert.equal(h.controller.state.draft.model.id, model.id);
    assert.equal(abandoned.setupState.loaded, false);
    h.controller.chooseModel(habitat);
    h.controller.destroy(); assert.equal(pending[1].signal.aborted, true);
    pending[1].resolve({selections: structuredClone(preparationSelections)}); await settle();
    assert.equal(h.controller.state.draft.setupState.loaded, false);
});

test("duplicate matches the full saved selection regardless of object-key order and never substitutes another area", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h, 1);
    await chooseVector(h, "references", h.context.vectors[0], "North");
    await h.controller.submit();
    const original = structuredClone(h.requests[0]);
    const chosen = original.inputs.area.selection, filter = chosen.filter;
    original.inputs.area.selection = {filter: {rules: filter.rules.map(rule => ({value: rule.value, operator: rule.operator, field: rule.field})), match: filter.match, enabled: filter.enabled},
        layerName: chosen.layerName, assetKey: chosen.assetKey, itemId: chosen.itemId, collectionId: chosen.collectionId};
    h.api.readModelInvocation = async () => ({...structuredClone(original), model: {...habitat, definition: habitat}});
    await h.controller.duplicateRun();
    assert.deepEqual(h.controller.state.draft.setupState.selectedSelection, preparationSelections[1]);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "ordered").inputs.area.selection, preparationSelections[1]);
    h.api.getHabitatPreparationSelections = async () => ({selections: [structuredClone(preparationSelections[0])]});
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.setupState.selectedSelection, null);
    assert.match(h.view.setup.inputs.area.preparationSelection.status.textContent, /original area is unavailable/);
    assert.equal(h.view.setup.run.disabled, true);
    await choosePreparationSelection(h); assert.equal(h.view.setup.run.disabled, false);
    original.inputs.area = {kind: "selectedArea", selectedBounds: {west: 1, south: 1, east: 2, north: 2}};
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.setupState.selectedSelection, null);
    assert.equal(h.view.setup.run.disabled, true);
    assert.match(h.view.setup.inputs.area.preparationSelection.status.textContent, /original area is unavailable/);
});

test("Earth Engine preparation selections keep drawn Reference sites independent and upload only those polygons", async t => {
    const references = drawnPolygonLayer("Forest", 2);
    const h = await fixture({drawings: [references]}); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h);
    edit(h.view.setup.inputs.references.source, "vector:" + references.key);
    await h.controller.submit();
    assert.equal(h.uploads.length, 1);
    assert.deepEqual(h.uploads[0].collection, exportAnnotationGeoJSON({name: references.label, polygons: references.polygons}));
    assert.deepEqual(h.requests[0].inputs.area, {kind: "catalogSelection", selection: preparationSelections[0]});
    assert.deepEqual(h.requests[0].inputs.references, {kind: "vector", selection: {kind: "capturedVector", reference: h.uploads[0].reference, layerName: "features", filter: references.filter}});
});


test("an abandoned duplicate cannot cancel the next draft's preparation-selection request", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    await choosePreparationSelection(h); await chooseVector(h, "references", h.context.vectors[0], "North");
    await h.controller.submit();
    let finishOldOptions;
    h.api.getHabitatEarthEngineOptions = () => new Promise(resolve => { finishOldOptions = resolve; });
    const duplicate = h.controller.duplicateRun();
    const pending = [];
    h.api.getHabitatPreparationSelections = signal => new Promise(resolve => pending.push({signal, resolve}));
    h.api.getHabitatEarthEngineOptions = async () => structuredClone(earthEngineOptions);
    h.controller.chooseModel(habitat);
    const current = h.controller.state.draft;
    finishOldOptions(structuredClone(earthEngineOptions)); await duplicate;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].signal.aborted, false);
    pending[0].resolve({selections: structuredClone(preparationSelections)}); await settle();
    assert.equal(h.controller.state.draft, current);
    assert.equal(current.setupState.loaded, true);
});


test("switching to preparation selections closes a hidden manual area editor while Reference sites stay independent", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy()); chooseStack(h);
    await chooseVector(h, "area", h.context.vectors[0], "North");
    await chooseVector(h, "references", h.context.vectors[1], "South");
    await h.controller.openVectorFilter("area");
    assert.equal(h.controller.state.draft.inputs.area.filterEditing, true);
    edit(h.view.setup.inputs.stack.source, "earthEngine");
    assert.equal(h.controller.state.draft.inputs.area.filterEditing, false);
    await choosePreparationSelection(h);
    assert.equal(h.view.setup.inputs.area.preparationSelection.source.parentElement.textContent, "Analysis area");
    await h.controller.submit(); assert.equal(h.requests.length, 1);
    await h.controller.duplicateRun();
    await chooseVector(h, "references", h.context.vectors[1], "South");
    await h.controller.openVectorFilter("references");
    edit(h.view.setup.inputs.stack.source, "manual");
    assert.equal(h.controller.state.draft.inputs.references.filterEditing, true);
    edit(h.view.setup.inputs.stack.source, "earthEngine");
    assert.equal(h.controller.state.draft.inputs.references.filterEditing, true);
    h.filters.at(-1).close();
});


test("off-map preparation selections show authoritative titles, layers and distinct filters without waiting for titles", async t => {
    const h = await fixture({vectors: []}); t.after(() => h.controller.destroy());
    const requests = [];
    h.api.getCatalogItem = (source, signal) => new Promise(resolve => requests.push({source, signal, resolve}));
    h.controller.chooseModel(habitat); await settle();
    const controls = h.view.setup.inputs.area.preparationSelection;
    assert.equal(requests.length, 1, "Selections sharing an Item use one metadata read");
    assert.equal(controls.source.children[1].textContent, 'basins · BASIN equals "North"');
    assert.equal(controls.source.children[2].textContent, 'basins · BASIN equals "South"');
    await choosePreparationSelection(h, 1);
    edit(h.view.setup.inputs.references.source, "raster:" + modelSourceKey(h.context.rasters[3])); await settle();
    assert.equal(h.view.setup.run.disabled, false, "Title retrieval does not gate selection or coverage");
    const source = controls.source; source.focus();
    requests[0].resolve({collection: selection.collectionId, id: selection.itemId, properties: {title: "River basins <img src=x>"}}); await settle();
    assert.equal(h.doc.activeElement, source);
    assert.match(controls.selectionDetails.textContent, /River basins <img src=x>.*basins.*South/);
    assert.ok(controls.selectionDetails.textContent.includes("Source: eolab-mounted-vectors / watersheds / data"));
    assert.equal(controls.root.querySelectorAll("img").length, 0);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "exact-selection").inputs.area,
        {kind: "catalogSelection", selection: preparationSelections[1]});
});

test("failed or stale Catalog title reads never block or rename a later preparation selection", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    h.api.getCatalogItem = async () => { throw new Error("Metadata unavailable"); };
    h.controller.chooseModel(habitat); await settle();
    await choosePreparationSelection(h); await chooseVector(h, "references", h.context.vectors[0], "North");
    assert.equal(h.view.setup.run.disabled, false);
    assert.equal(h.view.setup.inputs.area.preparationSelection.source.children[1].textContent, 'basins · BASIN equals "North"');
    assert.match(h.view.setup.inputs.area.preparationSelection.selectionDetails.textContent, /^basins.*watersheds/);
    let finish, signal;
    h.api.getCatalogItem = (_source, requestSignal) => new Promise(resolve => { finish = resolve; signal = requestSignal; });
    h.controller.chooseModel(habitat); await settle();
    h.controller.chooseModel(model);
    assert.equal(signal.aborted, true);
    finish({id: selection.itemId, properties: {title: "Stale title"}}); await settle();
    assert.equal(h.controller.state.draft.model.id, model.id);
});

test("matching area labels identify their sources and assets without repeating the layer name", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    const choices = [
        {...structuredClone(selection), itemId: "area-a"},
        {...structuredClone(selection), itemId: "area-b"},
        {...structuredClone(selection), itemId: "area-a", assetKey: "other-polygons"},
    ];
    h.api.getHabitatPreparationSelections = async () => ({selections: choices});
    h.api.getCatalogItem = async source => ({id: source.itemId, properties: {title: "study.gpkg — basins"}});
    h.controller.chooseModel(habitat); await settle();
    const controls = h.view.setup.inputs.area.preparationSelection;
    assert.deepEqual(controls.source.children.slice(1).map(option => option.textContent), choices.map(choice =>
        `study.gpkg — basins · BASIN equals "North" · Source: eolab-mounted-vectors / ${choice.itemId} / ${choice.assetKey}`));
    await chooseVector(h, "references", h.context.vectors[0], "North");
    await choosePreparationSelection(h, 2);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "distinct-source").inputs.area.selection, choices[2]);
    assert.ok(controls.selectionDetails.textContent.endsWith("Source: eolab-mounted-vectors / area-a / other-polygons"));
    await h.controller.submit();
    h.api.getHabitatPreparationSelections = async () => ({selections: [...choices].reverse()});
    await h.controller.duplicateRun();
    assert.equal(h.view.setup.inputs.area.preparationSelection.source.value, "0");
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "reordered-source").inputs.area.selection, choices[2]);
});

test("area titles preserve their text without appending an already named layer", async t => {
    const h = await fixture(); t.after(() => h.controller.destroy());
    for (const [title, label] of [
        ["basins", "basins"],
        ["workshop/regions.gpkg — basins", "workshop/regions.gpkg — basins"],
        ["Authored study — basins", "Authored study — basins"],
        ["Authored basin study", "Authored basin study · basins"],
        ["Authored study — basins expanded", "Authored study — basins expanded · basins"],
    ]) {
        h.api.getCatalogItem = async source => ({id: source.itemId, properties: {title}});
        h.controller.chooseModel(habitat); await settle();
        const controls = h.view.setup.inputs.area.preparationSelection;
        assert.equal(controls.source.children[1].textContent, `${label} · BASIN equals "North"`);
        await choosePreparationSelection(h, 1);
        assert.equal(controls.selectionDetails.textContent,
            `${label} · BASIN equals "South" · Source: eolab-mounted-vectors / watersheds / data`);
        assert.deepEqual(h.controller.state.draft.setupState.selectedSelection, preparationSelections[1]);
    }
});

test("adding a prepared area is explicit and independent of coverage, reference sites and submission", async t => {
    const displays = [];
    const h = await fixture({vectors: []}, (area, signal) => new Promise((resolve, reject) => displays.push({area, signal, resolve, reject})));
    t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.area.preparationSelection;
    const add = controls.root.querySelector("button");
    assert.equal(add?.textContent, "Add to map and zoom to area");
    assert.ok(add.className.split(" ").includes("models-action"), "use the same action style as the prepared-band map buttons");
    assert.ok(add.parentElement.className.split(" ").includes("models-habitat-map-choice"), "size the action to its label");
    assert.equal(add.type, "button");
    assert.equal(add.disabled, true);
    await choosePreparationSelection(h);
    assert.equal(add.disabled, false);
    assert.equal(displays.length, 0);
    add.dispatchEvent(new Event("click"));
    assert.deepEqual(displays[0].area, preparationSelections[0]);
    assert.equal(add.disabled, true);
    edit(h.view.setup.inputs.references.source, "raster:" + modelSourceKey(h.context.rasters[3]));
    edit(h.view.setup.inputs.stack.year, "2017"); await settle();
    assert.equal(h.view.setup.run.disabled, false);
    await choosePreparationSelection(h, 1);
    assert.equal(displays[0].signal.aborted, true);
    assert.equal(displays.length, 1, "choosing another area should not add it");
    add.dispatchEvent(new Event("click"));
    assert.deepEqual(displays[1].area, preparationSelections[1]);
    displays[0].resolve(); await settle();
    assert.equal(add.disabled, true, "the stale reply cannot finish the current request");
    displays[1].reject(new Error("Viewing this layer requires access.")); await settle();
    assert.match(controls.mapStatus.textContent, /Viewing this layer requires access/);
    assert.equal(add.disabled, false);
    assert.equal(h.view.setup.run.disabled, false);
    add.dispatchEvent(new Event("click"));
    displays[2].resolve(); await settle();
    assert.equal(controls.mapStatus.hidden, true);
    assert.equal(add.disabled, false);
    h.controller.setActive(false); h.controller.setActive(true);
    await h.controller.submit();
    assert.deepEqual(h.requests[0].inputs.area, {kind: "catalogSelection", selection: preparationSelections[1]});
    assert.equal(h.requests[0].inputs.references.kind, "raster");
});

test("a saved feature pick identifies the source layer before adding it and keeps the exact zoom selection", async t => {
    const areas = [];
    const h = await fixture({}, async area => { areas.push(area); });
    t.after(() => h.controller.destroy());
    const picked = {...preparationSelections[0], filter: {...preparationSelections[0].filter, featureIds: ["17"]}};
    h.api.getHabitatPreparationSelections = async () => ({selections: [picked]});
    h.controller.chooseModel(habitat); await settle();
    await choosePreparationSelection(h);
    const controls = h.view.setup.inputs.area.preparationSelection;
    const add = controls.root.querySelector("button");
    assert.equal(add.textContent, "Add source layer and zoom to selected features");
    add.dispatchEvent(new Event("click")); await settle();
    assert.deepEqual(areas, [picked]);
    assert.match(controls.mapStatus.textContent, /whole layer/);
});

test("changing the area, input mode or draft cancels only unfinished map additions", async t => {
    const displays = [];
    const h = await fixture({}, (_selection, signal) => new Promise(resolve => displays.push({signal, resolve})));
    t.after(() => h.controller.destroy());
    const controls = h.view.setup.inputs.area.preparationSelection;
    const add = controls.root.querySelector("button");
    await choosePreparationSelection(h);
    add.dispatchEvent(new Event("click"));
    displays[0].resolve(); await settle();
    await choosePreparationSelection(h, null);
    assert.equal(displays[0].signal.aborted, false, "Map layers owns the completed addition");
    assert.equal(add.disabled, true);
    await choosePreparationSelection(h);
    add.dispatchEvent(new Event("click"));
    edit(h.view.setup.inputs.stack.source, "manual");
    assert.equal(displays[1].signal.aborted, true);
    displays[1].resolve();
    edit(h.view.setup.inputs.stack.source, "earthEngine"); await settle();
    assert.equal(displays.length, 2);
    add.dispatchEvent(new Event("click"));
    h.controller.chooseModel(model);
    assert.equal(displays[2].signal.aborted, true);
    displays[2].resolve();
});

/** Present the primary model result with supporting files under Additional outputs. */
import { processingArtifactDownloadUrl } from "../processing/api.js";
import { formatDownloadBytes } from "../processing/presentation.js";
import { calculationValue } from "../processing/calculation-result-view.js";
import { observationLabel } from "../observation-period.js";

const RESULT_STATES = {no_matches: "No cells matched the condition.", no_valid_data: "No valid cells in this area.",
    invalid_arithmetic: "The expression has no defined numeric result.", overflow: "The result exceeded the supported numeric range."};

/** Describe the first and last observations used by a completed calculation.
 * @param {Object} coverage Saved UTC keys and any original precision and interval starts.
 * @param {(tag:string,text:string)=>HTMLElement} element Result card's element factory.
 * @return {HTMLElement[]} First and last observation labels for a raster or CSV result.
 */
function observationCoverageElements(coverage, element) {
    const labels = coverage.observationLabels;
    return [...new Set([coverage.firstObservation, coverage.lastObservation])].map((time, index) => {
        const end = new Date(time).toISOString(), start = labels?.explicitStarts?.[index];
        const label = observationLabel(end, labels?.period, start && new Date(start).toISOString()) ??
            end.replace("T", " ").replace(/(?:\.000)?Z$/, " UTC");
        return element("span", coverage.observationCount === 1 ? label : `${index === 0 ? "First" : "Last"} observation: ${label}`);
    });
}

/** Build a raster file card with the run's input coverage and local validation scale.
 * @param {Object} result Raster output.
 * @param {(tag:string,text?:string,className?:string)=>HTMLElement} element Owning view's DOM element factory.
 * @return {HTMLElement[]} Result cards.
 */
function rasterCards(result, element) {
    const card = element("article", "", "models-result");
    const filename = element("span", result.filename, "models-name");
    card.append(element("strong", result.label), filename,
        element("span", `${result.grid.width.toLocaleString()} × ${result.grid.height.toLocaleString()} pixels · ${result.validPixels.toLocaleString()} valid pixels`),
        element("span", `${formatDownloadBytes(result.bytes)} · GeoTIFF`));
    if (result.temporalCoverage !== undefined) {
        const coverage = result.temporalCoverage;
        card.append(
            element("span", `Units: ${coverage.unit}`),
            element("span", `Observations: ${coverage.observationCount.toLocaleString()}`),
            ...observationCoverageElements(coverage, element));
    }
    if (result.preparedInputCoverage !== undefined) {
        const {cachedTiles, requiredTiles, missingTiles} = result.preparedInputCoverage;
        card.append(element("span", `Prepared inputs: ${cachedTiles.toLocaleString()} of ${requiredTiles.toLocaleString()} tiles used.`));
        if (missingTiles > 0) card.append(element("span", "Areas without prepared inputs are shown as NoData."));
    }
    if (result.localValidation !== undefined) {
        const {blockWidthMeters, foldCount} = result.localValidation;
        card.append(element("p", `The model checked predictions within your reference area using ${foldCount} groups of ${blockWidthMeters.toLocaleString()} m blocks. Accuracy farther from these sites is untested.`, "models-help"));
    }
    return [card];
}

/** Build statistics cards from validated scalar rows and their recipe label.
 * @param {Object} result Statistics output.
 * @param {Function} element Owning view's DOM element factory.
 * @return {HTMLElement[]} Output heading and scalar cards.
 */
function statisticsCards(result, element) {
    return [element("strong", result.label), ...result.rows.map(row => {
        const card = element("article", "", "models-result");
        card.append(element("strong", row.label), element("code", row.expression),
            element("strong", calculationValue(row), "models-result-value"));
        if (row.state !== "ok") card.append(element("p", RESULT_STATES[row.state] ?? row.state));
        return card;
    })];
}

const AREA_STATISTIC_LABELS = new Map([
    ["count", "Valid pixels per observation"], ["sum", "Sum"], ["mean", "Mean"], ["min", "Minimum"], ["max", "Maximum"],
    ["stdev", "Population standard deviation"],
]);

/** Name a built-in area statistic or retain the label of a user-defined calculation.
 * @param {string} statistic Saved statistic identifier or calculation label.
 * @return {string} Human-readable statistic name or the unchanged calculation label.
 */
export function describeAreaStatistic(statistic) {
    return AREA_STATISTIC_LABELS.get(statistic) ?? statistic;
}

/** Preserve named raster columns and replace generated statistic IDs with readable labels.
 * @param {{label:string,expression:string}[]} calculations Saved columns in formula order.
 * @param {string} modelId Recipe that supplied the columns.
 * @return {{label:string,expression:string}[]} Display names paired with their original formulas.
 */
export function describeSeriesCalculations(calculations, modelId) {
    // Raster statistics assigns a stat-N ID to every column in an automatically submitted series.
    const generated = calculations.every(({label}) => /^stat-[1-9]\d*$/.test(label));
    if (!generated && modelId === "temporal-raster-stack") return calculations;
    return calculations.map(({label, expression}) => {
        if (!generated) return {label: describeAreaStatistic(label), expression};
        const preset = /^\s*(\w+)\s*\(\s*a\s*\)\s*$/.exec(expression)?.[1];
        return {label: preset === "pixelValue" ? "Pixel value" : AREA_STATISTIC_LABELS.get(preset) ?? expression, expression};
    });
}

/** Build a time-series summary for the downloadable CSV without loading its rows.
 * @param {Object} result Time-series output with its saved calculations and coverage.
 * @param {(tag:string,text?:string,className?:string)=>HTMLElement} element Owning view's DOM element factory.
 * @param {string} modelId Recipe that supplied the calculation labels.
 * @return {HTMLElement[]} Summary card naming the calculations performed for each observation.
 */
function timeSeriesCards(result, element, modelId) {
    const card = element("article", "", "models-result");
    const coverage = result.temporalCoverage;
    card.append(element("strong", result.label), element("span", result.filename, "models-name"));
    for (const {label: name, expression} of describeSeriesCalculations(result.calculations, modelId)) {
        card.append(element("span", `Statistic: ${name}`));
        if (name !== expression) card.append(element("code", expression));
    }
    if (coverage.unit) card.append(element("span", `Units: ${coverage.unit}`));
    card.append(
        element("span", `Observations: ${coverage.observationCount.toLocaleString()}`),
        ...observationCoverageElements(coverage, element),
        element("p", "The CSV contains each calculation's value and valid pixel count for every available observation.", "models-help"));
    return [card];
}

/** Show the number of source features represented in a vector result or table.
 * @param {Object} result Validated vector or per-feature table metadata.
 * @param {(tag:string,text?:string,className?:string)=>HTMLElement} element Owning view's DOM element factory.
 * @return {HTMLElement[]} One primary result card.
 */
function featureFileCards(result, element) {
    const card = element("article", "", "models-result");
    card.append(element("h5", result.displayName ?? result.label, "models-name"),
        element("span", `${result.featureCount.toLocaleString()} ${result.featureCount === 1 ? "feature" : "features"}`));
    return [card];
}

const RESULT_VIEWS = new Map([
    ["raster", {cards: rasterCards}],
    ["statistics", {cards: statisticsCards}],
    ["timeSeries", {cards: timeSeriesCards}],
    ["vector", {cards: featureFileCards}],
    ["featureTable", {cards: featureFileCards}],
]);

/** Show the primary output first, with optional individual result maps and supporting downloads.
 * @param {HTMLElement} root Container owned by the model run view.
 * @param {Object} result Output validated at the Processing API boundary.
 * @param {Object|null} manifest Available file inventory, or null while files are unavailable.
 * @param {(tag:string,text?:string,className?:string)=>HTMLElement} element Owning view's DOM element factory.
 * @param {(artifactId:string)=>void} showOutput Request display of one file.
 * @param {string} [modelId] Recipe ID identifying named calculations and additional habitat result maps.
 * @return {Array<{artifactId:string,label:string,button:HTMLButtonElement,error:HTMLElement}>} Stable file controls for map-state updates.
 * @throws {TypeError} If an internal caller bypasses output-type validation.
 */
export function renderModelResult(root, result, manifest, element, showOutput, modelId = "") {
    const listResultMaps = modelId === "habitat-condition";
    const view = RESULT_VIEWS.get(result.kind);
    if (!view) throw new TypeError("Unsupported model output type.");
    const cards = view.cards(result, element, modelId);
    if (listResultMaps && result.name === "reference_similarity") {
        cards[0].append(element("p", "Scores range from 0 to 1. Higher scores indicate a closer match between observed and predicted values.", "models-help"));
    }
    root.append(...cards);
    if (!manifest) return [];
    const primary = manifest.files.find(file => file.name === result.name);
    const controls = [appendFileActions(result.kind === "statistics" ? root : cards[0], primary, result.label, manifest.jobId, element, showOutput)];
    const details = element("details", "", "models-details");
    details.append(element("summary", "Additional outputs"));
    const distance = listResultMaps && manifest.files.find(file => file.name === "environmental_distance");
    const files = distance ? [distance, ...manifest.files.filter(file => file !== distance)] : manifest.files;
    for (const file of files) {
        // Earlier Habitat manifests may also contain the retired cutoff mask.
        if (file === primary || (listResultMaps && file.name === "environmental_applicability")) continue;
        const card = element("article", "", "models-result");
        if (listResultMaps && file.role === "result" && file.mediaType === "image/tiff") {
            card.append(element("strong", file.label, "models-name"));
            if (file.name === "environmental_distance") {
                card.append(element("p", "Distance to the reference pixel with the closest predictor values. Each varying predictor is scaled by its reference standard deviation. Zero means an exact match.", "models-help"));
            }
            controls.push(appendFileActions(card, file, file.label, manifest.jobId, element, showOutput));
            root.append(card);
            continue;
        }
        const label = file.displayName ?? (file.role === "provenance" ? "Calculation details" : file.label);
        const role = {result: "Result", intermediate: "Intermediate result", provenance: "Inputs and calculation settings"}[file.role];
        card.append(element("h5", label, "models-name"), element("span", `${role} · ${formatDownloadBytes(file.bytes)}`, "models-help"),
            element("span", file.filename, "models-help models-name"));
        controls.push(appendFileActions(card, file, label, manifest.jobId, element, showOutput));
        details.append(card);
    }
    if (details.children.length > 1) root.append(details);
    return controls;
}

/** Append one file's download, map action and display error to its result card.
 * @param {HTMLElement} root Result card or scalar-results container.
 * @param {Object} file Published file from the available inventory.
 * @param {string} label Human-readable result name for accessible actions.
 * @param {string} jobId Owning run identifier.
 * @param {(tag:string,text?:string,className?:string)=>HTMLElement} element Owning view's DOM element factory.
 * @param {(artifactId:string)=>void} showOutput Request display of one file.
 * @return {{artifactId:string,label:string,button:HTMLButtonElement,error:HTMLElement}} Stable controls for this file.
 */
function appendFileActions(root, file, label, jobId, element, showOutput) {
    const link = element("a", "Download", "models-action");
    link.href = processingArtifactDownloadUrl(file.url, jobId, file.artifactId);
    link.download = ""; link.title = label;
    link.setAttribute("aria-label", `Download ${label}`);
    const actions = element("div", "", "models-actions");
    const button = element("button", "", "models-action");
    button.type = "button"; button.hidden = true;
    button.setAttribute("aria-live", "polite"); button.setAttribute("aria-atomic", "true");
    button.addEventListener("click", () => {
        if (!button.hidden && button.getAttribute("aria-disabled") !== "true") showOutput(file.artifactId);
    });
    const error = element("p", "", "models-error"); error.setAttribute("role", "alert"); error.hidden = true;
    actions.append(button, link);
    root.append(actions, error);
    return {artifactId: file.artifactId, label, button, error};
}

/** Update each file's map action while preserving its button and download link.
 * @param {Array<{artifactId:string,label:string,button:HTMLButtonElement,error:HTMLElement}>} controls File controls returned by renderModelResult.
 * @param {Object<string,{canShow?:boolean,onMap?:boolean,busy?:boolean,error?:string}>} [previews={}] Map availability, inclusion and loading states keyed by file ID.
 * @return {void}
 */
export function updateModelFileActions(controls, previews = {}) {
    for (const {artifactId, label, button, error} of controls) {
        const state = previews[artifactId] ?? {};
        const caption = state.onMap ? "On map" : state.busy ? "Adding to map…" : "Show on map";
        button.hidden = !state.canShow;
        if (button.textContent !== caption) button.textContent = caption;
        button.setAttribute("aria-label", `${caption}: ${label}`);
        button.setAttribute("aria-disabled", String(Boolean(state.onMap || state.busy)));
        button.setAttribute("aria-busy", String(Boolean(state.busy)));
        const message = state.error ?? "";
        if (error.textContent !== message) error.textContent = message;
        error.hidden = !state.canShow || !message;
    }
}

/** Preview the map and download names that Processing will assign to this run. */
import { modelRunNameError } from "./inputs.js";

/** Extensions of the files published by the installed operations.
 * @type {Record<string,string>}
 */
const EXTENSIONS = {"image/tiff": ".tif", "text/csv": ".csv", "application/json": ".json",
    "application/geo+json": ".geojson", "application/zip": ".zip", "application/geopackage+sqlite3": ".gpkg"};

/** Match build_model_download_filename's portable name before the creation time is known.
 * @param {string} name Trimmed run name.
 * @return {string} Lowercase ASCII portion shared by the downloads.
 */
function portableRunName(name) {
    return name.normalize("NFKD").replace(/[^\x00-\x7f]/g, "").replace(/[^a-zA-Z0-9]+/g, "-")
        .replace(/^-|-$/g, "").toLowerCase() || "model-run";
}

/** Pair map labels with their files and group download-only and supporting files separately.
 * @param {import("./model-setup.js").ModelSetupUi["element"]} element Text-only element builder.
 * @param {HTMLElement} previews Container for this tool's results.
 * @param {Object} model Discovered recipe with an outputFiles entry per declared output.
 * @return {(name:string,draft:Object)=>void} Refresh the variable portions without closing disclosures.
 */
function buildOutputPreviews(element, previews, model) {
    const maps = element("div"), downloads = element("div");
    const supporting = element("details", "", "models-details");
    supporting.append(element("summary", "Supporting files"));
    const results = Object.entries(model.outputs).filter(([, output]) => output.role === "result");
    const layers = results.filter(([, output]) => output.presentation === "map");
    const single = results.length === 1;
    if (layers.length) {
        const collection = layers.some(([alias]) => model.outputFiles[alias].multipleFiles);
        const heading = collection ? "Map layers and downloads" : layers.length === 1
            ? "Map layer and download" : layers.length + " map layers and their downloads";
        maps.append(element("strong", single && !collection ? "Map layer" : heading));
        previews.append(maps);
    }
    if (results.length > layers.length) {
        downloads.append(element("strong", single ? "Download filename" : layers.length ? "Other downloads" : "Downloads"));
        previews.append(downloads);
    }
    previews.append(supporting);
    const titles = [], filenames = [];
    let bands;
    const provenance = {label: "Inputs and calculation settings", mediaType: "application/json"};
    for (const alias of [...Object.keys(model.outputs), "provenance"]) {
        const output = model.outputs[alias];
        const file = alias === "provenance" ? provenance : model.outputFiles[alias];
        const result = output?.role === "result";
        const map = result && output.presentation === "map";
        const row = element("div", "", "models-output-row");
        const parent = map ? maps : result ? downloads : supporting;
        parent.append(row);
        let prefix = alias, caption = file.label;
        if (file.multipleFiles) {
            const source = output.source.split(".")[1];
            if (source === "observed_minus_expected") {
                prefix = "response_[number]_[band]_" + source;
                caption += " · [band]";
                const details = element("details", "", "models-details");
                bands = {label: file.label, summary: element("summary"), list: element("ul"), labels: []};
                details.append(bands.summary, bands.list);
                row.append(details);
            } else if (source === "routing_dem") {
                prefix = source + "_[area]";
                caption += " · One file per drainage area";
            } else {
                prefix = "[file]";
                caption += " · Individual files are named during the run";
            }
        }
        if (map) {
            const title = element("div"), name = element("bdi");
            title.append(caption + " · ", name, " · [date and time]");
            row.append(title);
            titles.push(name);
            if (single && !file.multipleFiles) row.append(element("strong", "Download filename"));
        } else if (!single || !result) row.append(element("div", caption));
        const filename = element("code"), slug = element("bdi");
        const extension = EXTENSIONS[file.mediaType] ?? ".[extension]";
        filename.dir = "ltr";
        filename.append(prefix + "_", slug, "_[date_time]" + extension);
        row.append(filename);
        // Reserve the actual YYYY_MM_DD_HH_MM_SS and both separators within the 160-character limit.
        filenames.push({slug, available: 160 - prefix.length - 19 - 2 - extension.length});
    }

    return (name, draft) => {
        const portable = portableRunName(name);
        for (const title of titles) if (title.textContent !== name) title.textContent = name;
        for (const {slug, available} of filenames) {
            const value = portable.slice(0, available).replace(/-$/, "");
            if (slug.textContent !== value) slug.textContent = value;
        }
        if (bands) {
            const labels = draft.integration.getOutputBandLabels(draft);
            const count = labels.length;
            if (!bands.summary.textContent || count !== bands.labels.length || labels.some((label, index) => label !== bands.labels[index])) {
                bands.summary.textContent = bands.label + " · " + count + (count === 1 ? " map layer" : " map layers");
                bands.list.replaceChildren(...labels.map(label => element("li", label)));
                bands.labels = labels;
            }
        }
    };
}

/** Build a set of previews once so typing and status updates keep disclosures and focus intact.
 * @param {Pick<import("./model-setup.js").ModelSetupUi,"element"|"button">} ui Text-only setup controls.
 * @param {Object} model Installed recipe including resolved outputFiles from discovery.
 * @param {(label:string)=>void} onChange Update the shared draft name.
 * @return {{root:HTMLElement,input:HTMLInputElement,previews:HTMLDetailsElement,render:(draft:Object)=>boolean}} Name editor, file disclosure and validation for one setup.
 */
export function buildOutputNames({element, button}, model, onChange) {
    const root = element("section", "", "models-output-names");
    const header = element("div", "", "models-output-heading");
    const input = element("input");
    input.type = "text"; input.id = "models-run-label"; input.required = true;
    input.autocomplete = "off"; input.spellcheck = false;
    input.addEventListener("input", () => onChange(input.value));
    const label = element("label", "Run name");
    label.htmlFor = input.id;
    const reset = button("Use tool name", () => {
        input.value = model.title;
        onChange(input.value);
        input.focus();
    }, "models-action");
    header.append(label, reset);
    const calculator = model.id === "raster-calculator";
    const hint = element("p", calculator ? "One temporary GeoTIFF named with the run name, date and time." :
        "Results use this name and the run date and time.", "models-help");
    hint.id = "models-run-name-help";
    const error = element("p", "", "models-error");
    error.id = "models-run-name-error"; error.setAttribute("role", "alert");
    input.setAttribute("aria-describedby", hint.id + " " + error.id);
    const previews = element("details", "", "models-output-previews");
    previews.append(element("summary", calculator ? "Map layer and files" : "Output names and files"));
    const updatePreviews = buildOutputPreviews(element, previews, model);
    root.append(header, input, error, hint);

    /** Show validation feedback while typing and preserve the caret on other edits.
     * @param {Object} draft Current setup with its editable name and inputs.
     * @return {boolean} Whether the shared name is ready for submission.
     */
    function render(draft) {
        if (input.ownerDocument.activeElement !== input) input.value = draft.label;
        const name = draft.label.trim(), message = modelRunNameError(draft.label);
        reset.hidden = draft.label === model.title;
        error.hidden = !message;
        if (error.textContent !== message) error.textContent = message;
        input.setAttribute("aria-invalid", String(Boolean(message)));
        input.setCustomValidity(message);
        previews.hidden = Boolean(message);
        if (message) return false;
        updatePreviews(name, draft);
        return true;
    }
    return {root, input, previews, render};
}

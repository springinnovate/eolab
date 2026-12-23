/** Present the scientific record and the individual map copy in the workbench inspector. */
import {buildCatalogItemDetails} from "./catalog.js";
import {catalogUses, datasetPermissions, catalogPermission} from "./catalog-permissions.js";
import {createCatalogResultKeyEntry} from "./catalog-result-key.js";
import {
    createCuratedMetadataView, catalogAssetReference, createCatalogReferenceLink,
    catalogReferenceIdentity, safeCatalogHttpReference,
} from "./catalog-curated-metadata.js";

/** @typedef {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot} Layer */
/** @typedef {{label:string,value:string}} Fact */

/** Display selectable, aligned values. Retain zero and distinguish missing metadata.
 * @param {Document} document Owning document.
 * @param {Fact[]} rows Facts for one subject.
 * @return {HTMLDListElement} Label and value pairs.
 */
export function createCatalogMetadataList(document, rows) {
    const list = document.createElement("dl");
    list.className = "catalog-metadata";
    for (const {label, value} of rows) {
        const term = document.createElement("dt");
        term.textContent = label === "Nodata" ? "NoData" : label;
        const description = document.createElement("dd");
        description.textContent = value ?? "Not provided";
        list.append(term, description);
    }
    return list;
}

/** Group the record under a named, independently expandable heading.
 * @param {Document} document Owning document.
 * @param {string} title Section label.
 * @param {boolean} [open=false] Show the section immediately.
 * @return {HTMLDetailsElement} Section ready for its content.
 */
function disclosure(document, title, open = false) {
    const section = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = title;
    section.open = open;
    section.append(summary);
    return section;
}

/** Keep the band identity with each quantity, including when one file has many bands.
 * @param {Document} document Owning document.
 * @param {Array<{title:string,metadata:Fact[]}>} bands Bands in file order.
 * @param {string|null} description Already visible dataset description.
 * @return {HTMLElement} Band values with full units, descriptions and NoData.
 */
function bandValues(document, bands, description) {
    const section = disclosure(document, bands.length === 1 ? "Pixel values" : `Raster bands (${bands.length})`, true);
    for (const band of bands) {
        if (bands.length > 1) {
            const heading = document.createElement("h5");
            heading.textContent = band.title;
            section.append(heading);
        }
        const facts = band.metadata.filter(row => row.label !== "Description" || row.value !== description);
        section.append(createCatalogMetadataList(document, facts));
    }
    return section;
}

/** @typedef {{unlock?:(block:string)=>Promise<string|null>,retry?:()=>void,
 * check?:"pending"|"failed",outcome?:string}} AccessControls */

const permissionText = {allowed: "Allowed", key: "Key required", disabled: "Not permitted",
    unknown: "Couldn’t check access", pending: "Checking access…"};

/** Show each use and the provider terms even when the data cannot be added to the map.
 * @param {Document} document Owning document.
 * @param {Object} item Catalog Item with this browser's decisions.
 * @param {string} name Dataset name for a key request.
 * @param {AccessControls} controls Available commands and the last check.
 * @return {HTMLElement} Access and license terms with safe references.
 */
function accessTerms(document, item, name, {unlock, retry, check, outcome}) {
    const section = document.createElement("section");
    section.className = "dataset-access";
    const heading = document.createElement("h4");
    heading.textContent = "Access in this browser";
    heading.tabIndex = -1;
    section.append(heading);
    const permissions = datasetPermissions(item);
    const list = document.createElement("ul");
    const requests = [];
    let unknown = false;
    for (const [use, decision] of Object.entries(permissions)) {
        const state = check === "pending" ? "pending" : check === "failed" ? "unknown" : decision;
        const row = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = catalogUses[use].label;
        const value = document.createElement("span");
        value.className = "dataset-permission is-" + state;
        value.textContent = permissionText[state];
        row.append(label, value);
        list.append(row);
        if (state === "key") requests.push(catalogUses[use].request);
        if (state === "unknown") unknown = true;
    }
    section.append(list);
    if (outcome) {
        const notice = document.createElement("p");
        notice.setAttribute("role", "status");
        notice.textContent = outcome;
        section.append(notice);
    }
    if (unknown && retry) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "catalog-key-link";
        button.textContent = "Retry access check";
        button.addEventListener("click", retry);
        section.append(button);
    }
    if (requests.length && unlock) {
        const action = new Intl.ListFormat("en").format(requests);
        const entry = createCatalogResultKeyEntry(document, "dataset-access", name, unlock, action);
        section.append(entry.panel);
    }
    for (const terms of item.properties["eolab:license-access"]?.terms ?? []) {
        const paragraph = document.createElement("p");
        paragraph.textContent = [terms.provider, terms.license?.summary].filter(Boolean).join(" · ");
        const href = safeCatalogHttpReference(terms.license?.url ?? "");
        if (href) paragraph.append(createCatalogReferenceLink(document, {
            href, label: terms.license.name ?? "Full license", external: true,
        }));
        section.append(paragraph);
    }
    return section;
}

/** Present a published Item independently of map membership or rendering eligibility.
 * @param {Document} document Owning document.
 * @param {Object} item Catalog Item with this browser's access decision.
 * @param {Object[]} collections Available STAC Collections.
 * @param {string} scanDisplayPathPrefix Configured display prefix for mounted assets.
 * @param {AccessControls} [controls] Optional commands for access changes in this visit.
 * @return {HTMLElement} Measurements, coverage, files and source references.
 * @throws {TypeError} If the Item lacks a valid Catalog identity for a file action.
 */
export function createDatasetDetails(document, item, collections, scanDisplayPathPrefix, controls = {}) {
    const inspector = buildCatalogItemDetails(item, collections, scanDisplayPathPrefix);
    const content = document.createElement("div");
    content.className = "dataset-details";
    const overview = document.createElement("div");
    const resources = document.createElement("div");
    content.append(overview, resources);
    const properties = item.properties;
    const curated = properties["eolab:metadata"];
    overview.append(accessTerms(document, item, inspector.title, controls));
    const description = document.createElement("p");
    description.className = "catalog-inspector-description";
    description.textContent = inspector.description || "No description provided.";
    overview.append(description);

    const primary = inspector.assets?.find(asset => asset.key === "data" && item.assets.data.roles?.includes("data"));
    if (primary?.bands.length) overview.append(bandValues(document, primary.bands, inspector.description));
    const technical = disclosure(document, "Catalog record");
    const identity = [{label: "Item title", value: inspector.title}];
    const coverage = [], values = [];
    for (const row of inspector.metadata) {
        if (["Item ID", "Collection", "Dataset type", "Footprint geometry", "Source file modified",
            "Grid transform"].includes(row.label)) identity.push(row);
        else if (["Variables", "Feature count", "Geometry type", "Layer name", "Layer alias"].includes(row.label)) values.push(row);
        else coverage.push(row);
    }
    if (values.length) {
        const measurements = disclosure(document, inspector.assets === null ? "Measurements" : "Features", true);
        measurements.append(createCatalogMetadataList(document, values));
        overview.append(measurements);
    }
    if (coverage.length) {
        const extent = disclosure(document, "Coverage", true);
        extent.append(createCatalogMetadataList(document, coverage));
        overview.append(extent);
    }
    technical.append(createCatalogMetadataList(document, identity));
    if (inspector.fields.length) {
        const fields = disclosure(document, `Fields (${inspector.fields.length})`);
        fields.append(createCatalogMetadataList(document, inspector.fields));
        overview.append(fields);
    }

    // Data actions own their destinations even when a citation repeats the URL.
    const dataReferenceOwners = new Map();
    for (const asset of inspector.assets ?? []) {
        const sourceAsset = item.assets[asset.key];
        if (!sourceAsset.roles?.includes("data")) continue;
        const reference = catalogAssetReference(item, asset.key, sourceAsset);
        if (reference?.external !== true) continue;
        const destination = catalogReferenceIdentity(reference.href);
        if (!dataReferenceOwners.has(destination)) dataReferenceOwners.set(destination, asset.key);
    }
    const references = new Set(dataReferenceOwners.keys());
    if (curated) overview.append(createCuratedMetadataView(curated, {
        documentContext: document, section: "context", references,
    }));
    // Reserve canonical publication links before checking duplicate file references.
    const sources = disclosure(document, "Sources and citation", true);
    const attribution = properties["eolab:attribution"];
    const license = properties.license;
    const facts = [];
    if (attribution && attribution !== curated?.attribution) facts.push({label: "Attribution", value: attribution});
    if (license && license !== curated?.license) facts.push({label: "License", value: license});
    if (facts.length) sources.append(createCatalogMetadataList(document, facts));
    const href = safeCatalogHttpReference(properties["eolab:source_url"] ?? "");
    if (curated) {
        const publications = createCuratedMetadataView(curated, {documentContext: document, section: "references", references});
        if (publications.children.length) sources.append(publications);
    }
    if (href && !references.has(catalogReferenceIdentity(href))) {
        references.add(catalogReferenceIdentity(href));
        sources.append(createCatalogReferenceLink(document, {href, label: href, external: true}));
    }
    const files = disclosure(document, "Data and supporting files");
    if (inspector.assets?.length === 0) {
        const empty = document.createElement("p");
        empty.textContent = "No files are recorded for this dataset.";
        files.append(empty);
    }
    for (const asset of inspector.assets ?? []) {
        const sourceAsset = item.assets[asset.key];
        const assetCurated = sourceAsset["eolab:metadata"];
        const reference = catalogAssetReference(item, asset.key, sourceAsset);
        const referenceIdentity = reference?.external === true
            ? catalogReferenceIdentity(reference.href) : null;
        const repeatedReference = referenceIdentity !== null
            && references.has(referenceIdentity)
            && dataReferenceOwners.get(referenceIdentity) !== asset.key;
        const assetCard = document.createElement("article");
        assetCard.className = "catalog-asset";
        const assetHeading = document.createElement("h5");
        assetHeading.textContent = asset.title;
        assetCard.append(assetHeading);
        const fileAccess = sourceAsset["eolab:license-access"];
        const guarded = fileAccess || sourceAsset["eolab:access"]?.kind === "guarded";
        if (guarded && (controls.check || !fileAccess?.allowed?.downloads)) {
            const notice = document.createElement("p");
            const state = controls.check === "pending" ? "pending" : controls.check ? "unknown"
                : catalogPermission(fileAccess ?? {}, "downloads");
            notice.textContent = "Download · " + permissionText[state];
            assetCard.append(notice);
        } else if (reference !== null && !repeatedReference) {
            const link = createCatalogReferenceLink(document, reference);
            link.setAttribute("aria-label", reference.label + ": " + asset.title);
            assetCard.append(link);
            if (reference.external) references.add(catalogReferenceIdentity(reference.href));
        }
        const assetDescription = assetCurated ? assetCurated.description : sourceAsset.description;
        if (assetDescription != null) {
            const fileSummary = document.createElement("p");
            fileSummary.className = "catalog-inspector-description";
            fileSummary.textContent = assetDescription;
            assetCard.append(fileSummary);
        }
        if (assetCurated) assetCard.append(createCuratedMetadataView(assetCurated, {
            documentContext: document, scope: "file", headingLevel: 6, section: "context", references,
        }));
        const fileDetails = disclosure(document, "File details");
        fileDetails.append(createCatalogMetadataList(document, [
            {label: "Asset key", value: asset.key},
            ...(repeatedReference ? [{label: "Source reference", value: reference.href}] : []),
            ...asset.metadata,
        ]));
        if (assetCurated) fileDetails.append(createCuratedMetadataView(assetCurated, {
            documentContext: document, scope: "file", headingLevel: 6, section: "references", references,
        }));
        if (asset !== primary && asset.bands.length) fileDetails.append(bandValues(document, asset.bands, null));
        assetCard.append(fileDetails);
        // Preserve the full record for a repeated publication without duplicating the action.
        (repeatedReference ? technical : files).append(assetCard);
    }
    if (files.children.length > 1) resources.append(files);
    if (sources.children.length > 1) resources.append(sources);
    resources.append(technical);
    return content;
}

/** Refresh the dataset in place, retaining the reading position and expanded file records.
 * @param {HTMLElement} content Current visit.
 * @param {HTMLElement} replacement Fresh dataset presentation with updated access and links.
 * @return {void}
 */
export function updateDatasetDetails(content, replacement) {
    const doc = content.ownerDocument;
    const body = content.closest("#catalog-inspector-body");
    const scrollTop = body.scrollTop;
    const disclosures = "details:not(.catalog-key-panel)";
    const opened = Array.from(content.querySelectorAll(disclosures), section => section.open);
    const focus = "summary, a, button, textarea, [tabindex]";
    const active = doc.activeElement;
    const restore = content.contains(active);
    // A different key exchange may finish while this visit's field is being edited.
    // Move the unsent form itself so the key never enters application or draft state.
    const panel = content.querySelector(".catalog-key-panel");
    const nextPanel = replacement.querySelector(".catalog-key-panel");
    if (panel?.open && !panel.querySelector("textarea").readOnly &&
        (nextPanel || replacement.querySelector(".is-pending"))) {
        nextPanel?.remove();
        replacement.querySelector(".dataset-access").append(panel);
    }
    const index = restore && !active.closest(".dataset-access")
        ? [...content.querySelectorAll(focus)].filter(el => !el.closest(".dataset-access")).indexOf(active) : -1;
    content.replaceChildren(...replacement.children);
    content.querySelectorAll(disclosures).forEach((section, i) => { section.open = opened[i] ?? section.open; });
    if (restore && content.contains(active)) {
        active.focus({preventScroll: true});
    } else if (restore) {
        const candidate = [...content.querySelectorAll(focus)].filter(el => !el.closest(".dataset-access"))[index];
        (candidate?.textContent === active.textContent ? candidate : content.querySelector(".dataset-access h4"))
            .focus({preventScroll: true});
    }
    body.scrollTop = scrollTop;
}

/** Show this browser's original upload independently of the map copy's display name.
 * @param {Document} document Owning document.
 * @param {import("./uploads/api.js").VectorUpload|import("./uploads/api.js").UploadSummary} upload Authorized file metadata.
 * @return {HTMLElement} File lifetime and any admitted vector schema.
 */
export function createUploadDetails(document, upload) {
    const section = document.createElement("div");
    const rows = [
        {label: "Access", value: "Private to this browser"},
        {label: "Stored size", value: upload.size_bytes.toLocaleString() + " bytes"},
        {label: "Uploaded", value: upload.created_at},
        {label: "Expires", value: upload.expires_at},
    ];
    if ("geometry_type" in upload) {
        rows.push({label: "Layer name", value: upload.layer_name}, {label: "Geometry type", value: upload.geometry_type});
        const fields = Object.entries(upload.fields);
        const schema = disclosure(document, `Fields (${fields.length})`);
        schema.append(createCatalogMetadataList(document, fields.map(([label, value]) => ({label, value}))));
        section.append(createCatalogMetadataList(document, rows), schema);
    } else section.append(createCatalogMetadataList(document, rows));
    return section;
}

/** @typedef {{label:string,run:()=>void,icon?:SVGElement,source?:boolean,remove?:boolean}} LayerCommand */

/** Keep copy properties and source commands separate. Refresh the same buttons through
 * a rename, visibility change or style edit so keyboard focus and provenance survive.
 * @param {Document} document Owning document.
 * @param {Layer} layer Inspected map copy.
 * @param {LayerCommand[]} actions Commands bound to this layer key.
 * @param {string|null} datasetName Scientific title of the original Catalog Item.
 * @param {string|null} description Dataset description when available.
 * @param {HTMLElement|null} extra Authorized upload or provenance content.
 * @return {{element:HTMLElement,update:(current:Layer,position:number)=>void}} Layer view and refresh operation.
 */
export function createLayerOverview(document, layer, actions, datasetName, description, extra) {
    const element = document.createElement("div");
    element.className = "layer-overview";
    const copy = document.createElement("div");
    const properties = document.createElement("div");
    const commands = document.createElement("div");
    commands.className = "retained-layer-commands";
    copy.append(properties, commands);
    const source = document.createElement("section");
    source.className = "layer-source";
    const heading = document.createElement("h4");
    heading.textContent = datasetName ? "Source dataset" : layer.sourceOrigin === "upload" ? "Uploaded file"
        : layer.group ? "Producing run" : "Source";
    const name = document.createElement("strong");
    source.append(heading, name);
    for (const action of actions) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = action.label;
        if (action.icon) button.prepend(action.icon);
        if (action.source) button.className = "inspect-source";
        if (action.remove) button.className = "layer-remove-action";
        button.addEventListener("click", action.run);
        (action.source ? source : commands).append(button);
    }
    if (description) {
        const text = document.createElement("p");
        text.className = "catalog-inspector-description";
        text.textContent = description;
        source.append(text);
    }
    if (extra) source.append(extra);
    element.append(copy);
    if (datasetName || layer.sourceName || layer.group || extra) element.append(source);

    /** Refresh the facts that follow this particular map copy.
     * @param {Layer} current Snapshot with the same key.
     * @param {number} position One-based position in Map layers.
     * @return {void}
     */
    function update(current, position) {
        const opacity = current.effectiveOpacity ?? current.opacity;
        name.textContent = datasetName ?? current.group?.label ?? current.sourceName;
        const rows = [
            {label: "Map position", value: String(position)},
            {label: "Visibility", value: current.visible ? "Visible" : "Hidden"},
            {label: "Opacity", value: opacity == null ? null : `${Number((opacity * 100).toFixed(8))}%`},
            {label: "Active filter", value: current.canFilter ? current.filterStatus || "None" : null},
            {label: "Variable", value: current.timeline?.variableLabel},
            current.timeline?.range ? {label: "Range statistic", value: current.timeline.range.label}
                : {label: "Observation time (UTC)", value: current.timeline?.time},
            {label: "Unit", value: current.valueUnit},
            {label: "Source layer", value: current.sourceName !== name.textContent && current.sourceName !== current.label ? current.sourceName : null},
            {label: "Attribution", value: current.attribution},
        ];
        properties.replaceChildren(createCatalogMetadataList(document, rows.filter(row => row.value)));
    }
    return {element, update};
}

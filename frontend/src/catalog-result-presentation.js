/**
 * Compact presentation rules for Catalog search results.
 *
 * Search results preserve descriptive titles and abbreviate dataset paths to
 * their filenames and distinguishing context. Complete STAC metadata remains
 * in the item inspector.
 */

/** Report map display failures separately from a confirmed analysis permission.
 * @param {Object|null} item Dataset for the map command.
 * @param {import("./catalog-map-actions.js").CatalogMapActionState} state Current operation and outcome.
 * @returns {string} Local status without implying the raster was added.
 */
export function catalogMapStatus(item, {pendingAction, feedback, visualization, retained}) {
    if (pendingAction) return pendingAction.statusText;
    const message = feedback?.message ?? "";
    const access = item?.properties?.["eolab:license-access"];
    if (feedback?.isError && !retained && visualization?.kind === "raster" &&
        !visualization.metadata?.temporal && access?.allowed?.analyze === true) {
        return message + " Analysis is allowed for this dataset.";
    }
    return message;
}

/** Scanner-supported file and container endings that identify path titles. */
const CATALOG_FILE_PATH = /\.(?:tiff?|gpkg|gdb|shp|geojson|zip)[\\/]*$/i;

/**
 * Normalize one optional Catalog label to a non-empty string.
 *
 * @param {unknown} value Candidate label from Item metadata or a type lookup.
 * @return {string|null} Trimmed text, or null for blank or non-string values.
 */
function optionalLabel(value) {
    return typeof value === "string" && value.trim() !== ""
        ? value.trim()
        : null;
}

/**
 * Return the basename of a Catalog path using either path separator.
 *
 * @param {string} path Recognized source path; may end in separators.
 * @return {string} Final path segment after normalizing separators and removing
 * trailing separators; an empty string when no segment remains.
 */
function basename(path) {
    const normalizedPath = path.replaceAll("\\", "/").replace(/\/+$/, "");
    return normalizedPath.split("/").at(-1) ?? normalizedPath;
}

/**
 * Convert a path slug into compact readable context.
 *
 * @param {string} segment One directory name or hazard slug from a source path.
 * @return {string} Trimmed text with runs of hyphens and underscores replaced
 * by single spaces; an empty string when the segment contains only separators
 * or whitespace.
 */
function formatReadablePathSegment(segment) {
    return segment.replaceAll(/[-_]+/g, " ").trim();
}

/**
 * Preserve a descriptive Item title or recognize its dataset path and layer.
 *
 * Curated metadata supplies display text, including titles resembling paths.
 * Otherwise only scanner-supported filename endings identify paths. Native
 * vector metadata identifies a container's source asset and named layer.
 *
 * @param {Object} item STAC Item with optional title, curated metadata, native
 * vector source binding, legacy layer metadata, and source asset titles.
 * @return {{sourcePath:string|null,fullTitle:string,layerName:string|null}}
 * Identity with a recognized sourcePath for filename extraction, or null for
 * descriptive text; fullTitle preserves the Item title (falling back to its id
 * or "Untitled dataset"). The layerName comes from the native source binding,
 * explicit layer metadata, or is null when absent.
 */
function getCatalogSourceIdentity(item) {
    const curatedTitle = optionalLabel(item.properties?.["eolab:metadata"]?.title);
    const itemTitle = curatedTitle ?? optionalLabel(item.properties?.title);
    const itemIdentifier = optionalLabel(item.id) ?? "Untitled dataset";
    const fullTitle = itemTitle ?? itemIdentifier;
    const vectorSource = item.properties?.["eolab:vector_source"];
    const nativeLayerName = optionalLabel(vectorSource?.layer_name);
    const layerName = nativeLayerName
        ?? optionalLabel(item.properties?.["eolab:layer_name"])
        ?? optionalLabel(item.properties?.["eolab:geopackage_layer"]);

    if (curatedTitle !== null) {
        return { sourcePath: null, fullTitle, layerName };
    }

    let sourcePath = fullTitle;
    if (layerName !== null) {
        const pathSegments = sourcePath.replaceAll("\\", "/").split("/");
        if (
            pathSegments.length > 1
            && pathSegments.at(-1) === layerName
            && /\.(?:gdb|gpkg)$/i.test(pathSegments.at(-2))
        ) {
            sourcePath = pathSegments.slice(0, -1).join("/");
        }
        const assetTitle = optionalLabel(item.assets?.[vectorSource?.asset_key]?.title);
        const namedContainerTitle = nativeLayerName !== null && /\.(?:gpkg|gdb) — /i.test(fullTitle);
        if (assetTitle !== null && CATALOG_FILE_PATH.test(assetTitle)
            && (CATALOG_FILE_PATH.test(sourcePath) || namedContainerTitle)) {
            sourcePath = assetTitle;
        }
    }
    return {
        sourcePath: CATALOG_FILE_PATH.test(sourcePath) ? sourcePath : null,
        fullTitle,
        layerName,
    };
}

/**
 * Derive concise directory context for one source path.
 *
 * @param {string} sourcePath Source path using forward or backward separators.
 * @return {string|null} Readable hazard and historic/future context from the
 * nearest matching ancestor, otherwise the readable immediate parent folder,
 * or null when the path has no parent segment.
 */
function getCatalogPathContext(sourcePath) {
    const pathSegments = sourcePath
        .replaceAll("\\", "/")
        .split("/")
        .filter((segment) => segment !== "");
    if (pathSegments.length < 2) {
        return null;
    }
    const parentSegments = pathSegments.slice(0, -1);
    for (const segment of parentSegments.toReversed()) {
        const hazardPeriod = segment.match(/^(.+?)-(historic|future)(?:-|$)/i);
        if (hazardPeriod !== null) {
            return `${formatReadablePathSegment(hazardPeriod[1])} · ${hazardPeriod[2].toLowerCase()}`;
        }
    }
    return formatReadablePathSegment(parentSegments.at(-1));
}

/**
 * Build the compact and accessible identity for one Catalog result.
 *
 * @param {Object} item STAC Item whose optional title, id, vector layer name,
 * and asset titles supply its readable name or source-file context.
 * @param {string|undefined} datasetType Display label from the mounted dataset
 * type lookup, such as "Raster" or "Vector"; undefined for an unknown type.
 * @return {{filename:string,context:string|null,datasetType:string|null,
 * fullTitle:string,accessibleLabel:string}} Presentation whose filename is the
 * full descriptive title or a recognized path's basename, with optional layer
 * or directory context, a normalized type label, the full Item title (or its
 * fallback), and an accessible details-action label retaining that identity.
 */
export function buildCatalogResultPresentation(item, datasetType) {
    const { sourcePath, fullTitle, layerName } = getCatalogSourceIdentity(item);
    const filename = sourcePath === null ? fullTitle : basename(sourcePath);
    const pathContext = sourcePath === null ? null : getCatalogPathContext(sourcePath);
    const context = layerName === null
        ? pathContext
        : `Layer: ${layerName}`;
    const normalizedDatasetType = optionalLabel(datasetType);
    const accessibleParts = [filename, context, normalizedDatasetType]
        .filter((part) => part !== null);
    if (fullTitle !== filename) {
        accessibleParts.push(`Source: ${fullTitle}`);
    }
    return {
        filename,
        context,
        datasetType: normalizedDatasetType,
        fullTitle,
        accessibleLabel: `Details for ${accessibleParts.join(", ")}`
    };
}

/**
 * Pick distinguishing facts from the published Item. Never treat a file
 * timestamp as an observation or an envelope as surveyed coverage.
 * @param {Object} item STAC Item from search.
 * @return {[string|null,string|null]} Place or grid context and a date or period, when supplied.
 */
export function catalogResultFacts(item) {
    const properties = item.properties ?? {};
    const metadata = properties["eolab:metadata"];
    const annotations = metadata?.annotations;
    const place = optionalLabel(annotations?.location) ?? optionalLabel(annotations?.study_location);
    const shape = properties["proj:shape"];
    const geometry = properties["table:columns"]?.find(column => column.name === properties["table:primary_geometry"]);
    const spatial = place ?? geometry?.type ?? (shape ? `${shape[1]} × ${shape[0]} px`
        : properties["proj:epsg"] ? `EPSG:${properties["proj:epsg"]}` : null);
    const extent = properties["cube:dimensions"]?.time?.extent;
    const observation = properties["eolab:time_basis"] === "observation";
    const start = extent?.[0] ?? (observation && (properties.datetime ?? properties.start_datetime));
    const end = extent?.[1] ?? (observation && properties.end_datetime);
    const study = optionalLabel(metadata?.study_time);
    const period = start ? [start, end].filter(Boolean).map(value => value.slice(0, 10)).join(" – ")
        : study ? `Study ${study}` : null;
    return [spatial, period];
}

/**
 * Describe membership independently of the visibility of any one layer.
 * @param {import("./catalog-map-actions.js").CatalogCopy[]} copies Retained layers of one source.
 * @return {string} Compact status for results and dataset actions.
 */
export function catalogMembership(copies) {
    if (!copies.length) return "";
    if (copies.length === 1) return copies[0].visible ? "On map · Visible" : "On map · Hidden";
    return `${copies.length} on map · ${copies.filter(copy => copy.visible).length} visible`;
}

/**
 * Distinguish identically named copies using their current position in Map layers.
 * @param {import("./catalog-map-actions.js").CatalogCopy} copy Layer in drawing order.
 * @return {string} Label for choosing the target of a layer command.
 */
export function catalogCopyLabel(copy) {
    return `${copy.position}. ${copy.label} · ${copy.visible ? "Visible" : "Hidden"}`;
}

/**
 * Format the concise count shown immediately above Catalog results.
 *
 * @param {Object} itemCollection Validated STAC ItemCollection response.
 * @param {number} itemCollection.numberMatched Matched-Item count to display.
 * @param {boolean} [itemCollection.numberMatchedEstimated=false] Whether the
 * count is an estimate rather than an exact match count.
 * @return {string} Locale-formatted count followed by "result" or "results",
 * with " (est.)" after the number when the count is estimated.
 */
export function formatCatalogResultCount(itemCollection) {
    const resultCount = itemCollection.numberMatched;
    const noun = resultCount === 1 ? "result" : "results";
    const estimate = itemCollection.numberMatchedEstimated ? " (est.)" : "";
    return `${resultCount.toLocaleString()}${estimate} ${noun}`;
}

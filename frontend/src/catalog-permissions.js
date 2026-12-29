/** Describe the Catalog's decisions for this browser. Enforcement stays on the server. */
export const catalogUses = {
    view: {label: "View on map", request: "view", grant: "view this dataset on the map"},
    analyze: {label: "Use in analysis", request: "analyze", grant: "use this dataset in analysis"},
    downloads: {label: "Download source file", request: "download", grant: "download the source file"},
    shared_maps: {label: "Include in shared maps", request: "share", grant: "include this dataset in shared maps"},
};

/** Prefer the current decision (including administrator access) to the provider's default.
 * @param {Object|undefined} access Projected rules, absent for an unguarded source.
 * @param {string} use Catalog operation.
 * @returns {"allowed"|"key"|"disabled"|"unknown"} Outcome for just this use.
 */
export function catalogPermission(access, use) {
    if (!access || access.allowed?.[use] === true) return "allowed";
    if (access.allowed?.[use] !== false) return "unknown";
    if (access[use] === "key_required") return "key";
    return access[use] === "disabled" ? "disabled" : "unknown";
}

/** Resolve the native source file separately from its dataset and supporting files.
 * @param {Object} item Public Catalog Item.
 * @returns {Record<string,string>} One decision per use, in reading order.
 */
export function datasetPermissions(item) {
    const properties = item.properties;
    const access = properties?.["eolab:license-access"];
    const assetKey = properties?.["eolab:vector_source"]?.asset_key ?? "data";
    const asset = item.assets?.[assetKey];
    const download = asset?.["eolab:license-access"] ?? (asset?.["eolab:access"]?.kind === "guarded" ? {} : access);
    return Object.fromEntries(Object.keys(catalogUses).map(use =>
        [use, catalogPermission(use === "downloads" ? download : access, use)]));
}

/** Keep unrestricted results quiet. The row already offers a key when viewing needs one.
 * @param {Object} item Public Catalog Item.
 * @returns {string} Single restriction worth surfacing in search.
 */
export function catalogAccessHint(item) {
    const {view, analyze, downloads, shared_maps} = datasetPermissions(item);
    if (view === "disabled") return "Viewing not permitted";
    if (view === "unknown") return "Couldn’t check access";
    if (analyze === "key") return "Analysis needs a key";
    if (analyze === "disabled") return downloads === "disabled" && shared_maps === "disabled"
        ? "Viewing only" : "Analysis not permitted";
    if (downloads === "key") return "Download needs a key";
    if (shared_maps === "key") return "Sharing needs a key";
    return "";
}

/** Compare confirmed permissions, independent of what the accepted key was intended to grant.
 * @param {Object} previous Item before the key exchange.
 * @param {Object} current Item from a fresh Catalog read.
 * @returns {string} Outcome scoped to this dataset.
 */
export function catalogKeyOutcome(previous, current) {
    const before = datasetPermissions(previous);
    const after = datasetPermissions(current);
    const grants = Object.keys(catalogUses).filter(use => before[use] !== "allowed" && after[use] === "allowed");
    const changes = grants.map(use => catalogUses[use].grant);
    if (changes.length) return "You can now " + new Intl.ListFormat("en").format(changes) + ".";
    return "Access saved in this browser. This key doesn’t grant additional access to this dataset.";
}

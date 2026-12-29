/** Browser-safe display helpers for raster values and names. */

/**
 * Read a supplied raster label, curated dataset title, or original filename.
 *
 * @param {Object} item Catalog Item or source descriptor.
 * @return {string} Descriptor label, curated title, or filename from the guarded asset title or ordinary file URL.
 * @throws {TypeError} If the scanner-owned Asset URL is invalid.
 */
export function getRasterDisplayName(item) {
    if (item.source) return item.label;
    if (item.properties?.["eolab:metadata"]) {
        return item.properties["eolab:metadata"].title;
    }
    const asset = item.assets.data;
    // A guarded link identifies the Catalog asset. Its title already contains the literal filename.
    if (asset["eolab:access"]?.kind === "guarded") return asset.title.split("/").at(-1);
    const pathname = new URL(asset.href).pathname;
    return decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1));
}

/**
 * Return a curated title or concise filename stem for map-cursor presentation.
 *
 * @param {Object} item Catalog Item or source descriptor.
 * @return {string} Curated title, or decoded basename without its final extension.
 */
export function getRasterDisplayStem(item) {
    const name = getRasterDisplayName(item);
    return item.properties?.["eolab:metadata"] ? name : name.replace(/\.[^.]+$/, "");
}

/**
 * Read the display unit for the first band of the raster's data asset.
 * @param {Object|null} item Catalog Item or source descriptor for the sampled raster.
 * @return {string} Trimmed band unit, or empty for an unspecified unit or the dimensionless unit "1".
 */
export function getRasterBandDisplayUnit(item) {
    return formatRasterUnit(item?.assets?.data?.["raster:bands"]?.[0]?.unit);
}

/**
 * Read a unit from band or calculation metadata for a human-readable label.
 * @param {string|null|undefined} unit Source measurement unit.
 * @param {string} [dimensionlessLabel=""] Optional name for unit "1" when listing mixed units.
 * @return {string} Trimmed unit, empty for missing metadata, or the requested dimensionless label.
 */
export function formatRasterUnit(unit, dimensionlessLabel = "") {
    const label = typeof unit === "string" ? unit.trim() : "";
    return label === "1" ? dimensionlessLabel : label;
}

/**
 * Show a raster measurement in its source units, without changing its scale.
 * @param {number|string} value Original number, or text already formatted for a chart range or category.
 * @param {string|null|undefined} unit Unit from band or calculation metadata.
 * @return {string} Readout with the unit once, preserving the supplied precision.
 */
export function formatRasterValue(value, unit) {
    const label = formatRasterUnit(unit);
    return label ? `${value} ${label}` : String(value);
}

/**
 * Add the measurement unit to an axis, input or variable label.
 * @param {string} name Label identifying the measurement.
 * @param {string|null|undefined} unit Unit of the underlying measurement.
 * @return {string} Label with the unit in parentheses when applicable.
 */
export function formatRasterLabelWithUnit(name, unit) {
    const label = formatRasterUnit(unit);
    return label ? `${name} (${label})` : name;
}

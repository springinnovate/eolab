/** Name raster choices in Data tools and capture their original identities. */
import { rasterSourceKey, rasterSourceReference } from "../raster-source.js";

/** Mark the limits of a name that contains the separator between map names or sources.
 * @param {string} name One literal raster name.
 * @return {string} Quoted name with any nested quotation marks preserved.
 */
function quoteRasterName(name) {
    return /[“”]/.test(name) ? JSON.stringify(name) : `“${name}”`;
}

/** List distinct map names for a raster with several copies, quoting names that contain separators.
 * @param {{label?:string,sourceName?:string}} source Original choice with its numbered label.
 * @param {string[]} [mapNames] Current map views sorted by name.
 * @return {string} Names to show alongside the original, or an empty string for a single view or no aliases.
 */
export function rasterCopyNames(source, mapNames) {
    if (!mapNames || mapNames.length < 2) return "";
    const names = new Set(mapNames);
    if (names.size === 1 && (!source.sourceName || names.has(source.sourceName))) return "";
    names.delete(source.label);
    return [...names].map(name => /[·,"“”]/.test(name) ? quoteRasterName(name) : name).join(", ");
}

/** Put recognizable map names first in a Data tools raster selector.
 * @param {{label?:string,sourceName?:string}} source Raster with its original or numbered name.
 * @param {string[]} [mapNames] Current map names of this source.
 * @return {string} Display name independent of the submitted source identity.
 */
export function rasterInputName(source, mapNames) {
    const label = source.label ?? "Previously selected raster";
    const original = label.includes("·") ? quoteRasterName(label) : label;
    return [rasterCopyNames(source, mapNames), original].filter(Boolean).join(" · ");
}

/** Label unavailable raster options for people who cannot see the disabled styling.
 * @param {Object} source Model choice, possibly an unavailable input from an earlier run.
 * @param {string} [label] Name and optional role of the raster in this control.
 * @return {string} Choice name with its access or availability warning.
 */
export function rasterChoiceLabel(source, label = source.label) {
    return source.available === false ? `${label} (${source.analysisRestriction ?? "unavailable"})` : label;
}

/** Describe the map copies of a single raster without changing eligibility.
 * @param {{visible?:boolean, mapNames?:string[], visibleCount?:number}} source Raster choice with counts for repeated sources.
 * @return {string} Copy counts, a hidden-layer warning or an empty string for one visible layer.
 */
export function describeRasterVisibility(source) {
    return source.mapNames?.length > 1 ? source.mapNames.length + " on map · " + source.visibleCount + " visible" :
        source.visible === false ? "Hidden on map" : "";
}

/** Identify a raster or vector choice without using its label or map visibility.
 * @param {Object} source Path-free raster, Catalog dataset or uploaded vector reference.
 * @return {string} Stable choice key, including the variable and time for a single observation.
 * @throws {TypeError} If a raster or Catalog identity is invalid.
 */
export function modelSourceKey(source) {
    if (source.uploadId && source.kind !== "uploadedRaster") return JSON.stringify(["upload", source.uploadId]);
    return rasterSourceKey(source);
}

/** Capture an available raster choice using the ordinary path-free source contract.
 * @param {Object|null} raster Selected raster from Map layers.
 * @param {Object[]} sources Current source choices in this model setup.
 * @return {Object} Path-free original raster identity.
 * @throws {Error} If the source is missing, unavailable for analysis or expired.
 */
export function captureModelRaster(raster, sources) {
    if (raster?.analysisRestriction) throw new Error(`${raster.label} · ${raster.analysisRestriction}.`);
    if (raster?.available === false || raster?.kind === "runArtifact" && Date.parse(raster.expiresAt) <= Date.now())
        throw new Error("This raster is no longer available. Choose another input.");
    if (!raster || !sources.some(source => modelSourceKey(source) === modelSourceKey(raster)))
        throw new Error("Choose a raster from Map layers.");
    return rasterSourceReference(raster);
}

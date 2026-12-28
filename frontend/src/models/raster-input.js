/** Capture raster identities selected in Data tools. */
import { rasterSourceKey, rasterSourceReference } from "../raster-source.js";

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

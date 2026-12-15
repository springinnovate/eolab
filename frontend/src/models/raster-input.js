/** Capture raster identities selected in Data tools. */
import { rasterSourceReference } from "../raster-source.js";

/** Label unavailable raster options for people who cannot see the disabled styling.
 * @param {Object} source Model choice, possibly an unavailable input from an earlier run.
 * @param {string} [label] Name and optional role of the raster in this control.
 * @return {string} Choice name with its access or availability warning.
 */
export function rasterChoiceLabel(source, label = source.label) {
    return source.available === false ? `${label} (${source.analysisRestriction ?? "unavailable"})` : label;
}

/** Identify a raster or vector choice without using its label or map visibility.
 * @param {Object} source Catalog identity, uploaded vector or raster identity, or owned run-file reference.
 * @return {string} Composite identity for a choice list.
 */
export function modelSourceKey(source) {
    return JSON.stringify(source.kind === "runArtifact" ? [source.kind, source.jobId, source.artifactId]
        : source.kind === "uploadedRaster" ? [source.kind, source.uploadId]
        : source.uploadId ? ["upload", source.uploadId] : [source.collectionId, source.itemId]);
}

/** Capture an available raster choice using the ordinary path-free source contract.
 * @param {Object|null} raster Selected map raster, uploaded raster or owned run result.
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

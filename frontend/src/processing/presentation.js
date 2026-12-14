/** Shared Processing job and native-grid presentation. */
/**
 * Summarize an explicit CRS label or root WKT name/authority for display.
 * This reads presentation metadata only; projection remains backend-owned.
 * @param {string} crs Native CRS definition. @return {string} Compact name.
 */
export function describeClipCrs(crs) {
    const name = crs.match(/^(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|COMPD_CS)\["([^"]+)"/);
    if (!name) return crs;
    const authority = crs.match(/(?:AUTHORITY\["EPSG","(\d+)"\]|ID\["EPSG",(\d+)\])\]$/);
    return authority ? `${name[1]} (EPSG:${authority[1] ?? authority[2]})` : name[1];
}

/** Format file sizes without implying compression precision. @param {number} bytes Byte count. @return {string} Human-readable size. */
export function formatDownloadBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const unit = bytes < 1024 ** 2 ? "KiB" : bytes < 1024 ** 3 ? "MiB" : "GiB";
    const divisor = { KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }[unit];
    return `${(bytes / divisor).toFixed(1)} ${unit}`;
}

/** Describe the area chosen for a raster download, including its position when available.
 * @param {Object|null} area Requested area or prepared area with geographic bounds.
 * @param {{detailsOnly?:boolean}} [options] Show only the dimensions and location below an existing area label.
 * @return {string} Area description for the download window or history.
 */
export function describeClipArea(area, {detailsOnly = false} = {}) {
    if (!area) return "Choose an area.";
    if (area.kind === "wholeRaster") return "Entire raster";
    if (area.kind === "samplingBox") {
        const {sideLengthKm, center} = area.samplingBox;
        const details = `${sideLengthKm} × ${sideLengthKm} km · center ${center.latitude.toFixed(4)}°, ${center.longitude.toFixed(4)}°`;
        return detailsOnly ? details : `Sampling box · ${details}`;
    }
    if (area.kind === "polygonArea") return "Drawn polygons";
    if (area.kind === "catalogSelection" && !Array.isArray(area.bounds)) return "Selected polygons";
    if (area.kind === "polygonGroup" && !Array.isArray(area.bounds)) return "Combined polygon area";
    const values = area.selectedBounds
        ? [area.selectedBounds.west, area.selectedBounds.south, area.selectedBounds.east, area.selectedBounds.north]
        : area.bounds;
    const details = `W ${values[0].toFixed(4)}°, S ${values[1].toFixed(4)}°, E ${values[2].toFixed(4)}°, N ${values[3].toFixed(4)}°`;
    if (detailsOnly) return details;
    const label = area.kind === "polygons" ? "Drawn polygons" : area.kind === "catalogSelection" ? "Selected polygons" :
        area.kind === "polygonGroup" ? "Combined polygon area" : "Visible map area";
    return `${label} · ${details}`;
}

/** Format measured work without treating a running count as a total.
 * @param {{completed?:number|null,total?:number|null,unit?:string|null}} stage Current or retained stage.
 * @returns {string} Completed work and optional total, or empty for an unmeasured stage.
 */
export function describeStageCounts(stage) {
    if (stage.total > 0) return `${stage.completed ?? 0} of ${stage.total} ${stage.unit ?? "units"}`;
    if (stage.completed != null && stage.unit) return `${stage.completed} ${stage.unit} completed`;
    return "";
}

/** Describe a model job's lifecycle or server-supplied stage and measured work.
 * Stages without a description use a generic running label. Counts describe
 * the current stage, never an estimated percentage of the whole run.
 * @param {{status:string,expiresAt?:string|null,progress:{description?:string|null,completed?:number|null,total?:number|null,unit?:string|null}}} job Validated model run status.
 * @return {string} Lifecycle label or stage description with measured work when available.
 */
export function describeModelProgress(job) {
    const status = job.status === "ready" && Date.parse(job.expiresAt) <= Date.now() ? "expired" : job.status;
    if (status !== "running") return ({queued: "Queued", cancelling: "Cancelling…", ready: "Ready", failed: "Failed",
        cancelled: "Cancelled", interrupted: "Interrupted", expired: "Results expired", deleted: "Deleted"})[status] ?? status;
    const description = job.progress.description ?? "Running tool";
    const counts = describeStageCounts(job.progress);
    return counts ? `${description} · ${counts}` : `${description}…`;
}

/** Round a completion interval outward, showing a single maximum when it could finish now.
 * @param {number} lowerSeconds Earliest time in the estimated range, or zero for an upper bound.
 * @param {number} upperSeconds Latest time in the estimated range.
 * @returns {string} Approximate range or maximum in seconds, minutes, or hours.
 */
function durationRange(lowerSeconds, upperSeconds) {
    const unitSeconds = lowerSeconds || upperSeconds;
    const unit = unitSeconds >= 3600 ? 3600 : unitSeconds >= 60 ? 60 : 1;
    const lo = Math.floor(lowerSeconds / unit), hi = Math.ceil(upperSeconds / unit);
    const name = unit === 3600 ? "hour" : unit === 60 ? "minute" : "second";
    const amount = lowerSeconds > 0 && lo !== hi ? `${lo}–${hi}` : hi;
    return `${amount} ${name}${hi === 1 ? "" : "s"}`;
}

/** Describe queue or calculation time and any forecast through verified results.
 * @param {Object} job Owned status snapshot with an optional completion range.
 * @param {number} now Browser clock in epoch milliseconds.
 * @param {{showElapsed?:boolean}} [options] Show measured run time even when no forecast is available.
 * @returns {string} Elapsed time and any whole-run estimate, or empty for other jobs.
 */
export function describeCompletionEstimate(job, now, {showElapsed = false} = {}) {
    const estimate = job.completionEstimate;
    if (!["queued", "running"].includes(job.status)) return "";
    if (!estimate && !(showElapsed && job.status === "running")) return "";
    const queued = job.status === "queued";
    const since = queued ? job.createdAt : job.progress.stages?.[0]?.startedAt;
    const elapsed = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
    const duration = elapsed >= 60 ? `${Math.floor(elapsed / 60)} min ${elapsed % 60} sec` : `${elapsed} sec`;
    const observed = Number.isFinite(elapsed) ? `${queued ? "In queue" : "Elapsed"} ${duration}. ` : "";
    if (!estimate || estimate.lowerSeconds === null) return observed.trim();
    const range = durationRange(estimate.lowerSeconds, estimate.upperSeconds);
    const durationText = estimate.lowerSeconds === 0 ? `Within ${range}` : `About ${range}`;
    return observed + durationText + (queued ? " after the run starts." : " left.");
}

/** Describe a job's lifecycle and measured progress using its operation's response format.
 * @param {Object} job Validated Processing job snapshot, including its operation and progress.
 * @return {string} User-facing status or stage with measured work, without invented percentages.
 */
export function describeJobProgress(job) {
    if (job.operation === "model.run.v1") return describeModelProgress(job);
    if (job.status !== "running") return ({ queued: "Queued", cancelling: "Cancelling…", ready: "Ready",
        failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted",
        expired: "Download expired", deleted: "Deleted" })[job.status] ?? job.status;
    const progress = job.progress;
    if (progress.phase === "preparing") return job.operation === "raster.clip.v1" ? "Preparing download…" : "Preparing calculation…";
    if (progress.phase === "calculating" && job.operation === "raster.clip.v1") return "Starting download…";
    if (progress.phase === "calculating") return `Calculating · ${progress.completedBlocks ?? 0} of ${progress.totalBlocks ?? "?"} blocks`;
    if (progress.phase === "preparing_selected_polygons") return "Reading selected polygons…";
    if (progress.phase === "preparing_polygon_mask") return "Applying polygons…";
    if (progress.phase === "writing_results") return "Writing results…";
    if (progress.phase === "clipping") return `Clipping · ${progress.completedBlocks ?? 0} of ${progress.totalBlocks ?? "?"} source blocks`;
    return ({ creating_cog: "Creating GeoTIFF…", validating: "Checking GeoTIFF…",
        checksumming: "Verifying download…" })[progress.phase] ?? "Starting…";
}


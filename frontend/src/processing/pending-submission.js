/** Save a raster-clip request for retry after reloading or losing the server response.
 * Only source and area references, local attachment IDs, the retry identifier and label are stored.
 */
import { labeledRasterSource } from "../raster-source.js";
import { normalizeClipSubmissionArea } from "../selected-area.js";
const KEY = "eolab.processing.pending.v2";

/** Store one pending raster-clip request in this browser tab's session storage. */
export class PendingSubmissionStorage {
    /** @param {Storage|null} storage Browser session storage; null disables submission recovery. */
    constructor(storage) { this.storage = storage; }

    /** Restore a pending clip request, ignoring malformed or oversized saved records.
     * @return {Object|null} Source, area, retry identifier and saved display labels, or null if unavailable.
     */
    read() {
        try {
            const text = this.storage?.getItem(KEY);
            if (!text || text.length > 16384) return null;
            const value = JSON.parse(text);
            const source = labeledRasterSource(value.source, value.source?.label);
            if (
                !/^[A-Za-z0-9_-]{16,80}$/.test(value.requestId) ||
                typeof value.label !== "string" || value.label.length > 512) return null;
            const area = normalizeClipSubmissionArea(value.area);
            const {attachmentIds = [], polygonLabel} = value;
            if (polygonLabel !== undefined && (area.kind !== "catalogSelection" || typeof polygonLabel !== "string" ||
                !polygonLabel || polygonLabel.length > 640 || /[\u0000-\u001f\u007f]/.test(polygonLabel))) return null;
            if (!Array.isArray(attachmentIds) || !attachmentIds.every(id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id))) return null;
            return {source, area, requestId: value.requestId, label: value.label,
                ...(polygonLabel ? {polygonLabel} : {}),
                ...(attachmentIds.length ? {attachmentIds} : {})};
        } catch { return null; }
    }

    /** Persist before dispatch so a lost response can be retried safely.
     * @param {Object} value Captured source, area, local attachment IDs, request key and label.
     * @return {void}
     * @throws {Error} If storage is unavailable, full, or the record exceeds the recovery limit.
     */
    write(value) {
        if (!this.storage) throw new Error("Enable session storage in this browser to prepare a download.");
        const text = JSON.stringify(value);
        if (text.length > 16384) throw new Error("The download request is too large to save in this browser.");
        this.storage.setItem(KEY, text);
    }

    /** Clear a confirmed submission. @return {void} */
    clear() { this.storage?.removeItem(KEY); }
}

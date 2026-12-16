import { rasterSourceKey } from "../raster-source.js";
import { ACTIVE_JOB_STATES } from "./jobs.js";
import { processingDownloadUrl } from "./api.js";

import { describeClipCrs, formatDownloadBytes, describeClipArea, describeJobProgress } from "./presentation.js";
const RASTER_DOWNLOAD_MAX_BYTES = 1_000_000_000;

/** Show the current GeoTIFF and recover earlier files inside the layer window. */
export class RasterClipsView {
    /** Locate the download cards.
     * @param {Document} [documentContext=globalThis.document] Document containing the layer window.
     */
    constructor(documentContext = globalThis.document) {
        this.document = documentContext;
        this.elements = Object.fromEntries(["current", "recent", "recent-label", "jobs"]
            .map(name => [name, documentContext.querySelector(`#raster-clips-${name}`)]));
    }

    /** Connect job actions to the owning session.
     * @param {{onCancel:(id:string)=>void,onDelete:(id:string)=>void}} handlers Actions for the named job.
     * @return {void}
     */
    bind(handlers) {
        this.handlers = handlers;
    }


    /** Create an element with safe text. @param {string} tag HTML tag. @param {string} text Display text. @return {HTMLElement} Detached element. */
    element(tag, text) {
        const element = this.document.createElement(tag);
        element.textContent = text;
        return element;
    }

    /** Present accepted downloads without changing the layer’s draft or submitting a new job.
     * @param {{jobs:Object[],sources:Object[],jobActions:Set<string>}} state Owned downloads, labels and pending actions.
     * @param {Object|undefined} current Job for this map layer, if available.
     * @return {void}
     * @throws {TypeError} If a result URL is outside the owned job.
     */
    render(state, current) {
        const e = this.elements;
        e.current.hidden = !current;
        const jobSignature = JSON.stringify([current, [...state.jobActions], state.sources]);
        if (this.jobSignature !== jobSignature) {
            const focused = e.current.contains(this.document.activeElement);
            const focus = focused ? this.document.activeElement?.getAttribute("data-download-action") : null;
            const detailsOpen = e.current.querySelector("details")?.open ?? false;
            const card = current ? this.jobCard(current, state, true) : null;
            e.current.replaceChildren(...(card ? [card] : []));
            if (card && detailsOpen) card.querySelector("details").open = true;
            if (focused) (e.current.querySelector?.(`[data-download-action="${focus}"]`) ?? e.current).focus();
            this.jobSignature = jobSignature;
        }
        this.renderRecent(state, current?.jobId);
    }

    /** Describe a job's catalog identity without requiring a retained map layer.
     * @param {Object} job Validated owned clip job.
     * @param {Object[]} sources Offered original-source identities and display labels.
     * @return {string} Source label or saved filename/item identity.
     */
    sourceName(job, sources) {
        const identity = job.source ?? Object.values(job.sources ?? {})[0];
        const name = sources.find(item => identity && rasterSourceKey(item) === rasterSourceKey(identity))?.label
            ?? job.result?.filename ?? identity?.itemId ?? "Raster download";
        if (!identity?.variable) return name;
        const time = identity.time.replace("T", " ").replace(/(?:\.000)?(?:Z|\+00:00)$/, " UTC");
        return `${name} · ${identity.variable} · ${time}`;
    }

    /** Present other active or downloadable owned clips as compact recovery choices.
     * Expiration is server-owned; only authoritative job status determines availability.
     * @param {Object} state Clip jobs, action state and available catalog display labels.
     * @param {string|null|undefined} currentId Job already displayed outside the disclosure.
     * @return {void}
     */
    renderRecent(state, currentId) {
        const recent = state.jobs.filter(job => job.jobId !== currentId && (ACTIVE_JOB_STATES.has(job.status) || job.status === "ready"));
        this.elements.recent.hidden = recent.length === 0;
        this.elements["recent-label"].textContent = `Recent downloads (${recent.length})`;
        const signature = JSON.stringify([recent, state.sources, [...state.jobActions]]);
        if (this.recentSignature === signature) return;
        const focused = this.elements.jobs.contains(this.document.activeElement);
        const focus = focused ? this.document.activeElement?.getAttribute("data-download-action") : null;
        const open = new Set([...this.elements.jobs.querySelectorAll("details")]
            .filter(details => details.open).map(details => details.firstElementChild.getAttribute("data-download-action")));
        const cards = recent.map(job => {
            const card = this.jobCard(job, state);
            if (open.has(`${job.jobId}-details`)) card.querySelector("details").open = true;
            return card;
        });
        this.elements.jobs.replaceChildren(...cards);
        if (focused) (this.elements.jobs.querySelector(`[data-download-action="${focus}"]`) ?? this.elements["recent-label"]).focus();
        this.recentSignature = signature;
    }

    /** Build one immutable download's progress, result and secondary metadata.
     * @param {Object} job Validated owned clip job with source, area and optional result.
     * @param {Object} state Available display labels and in-flight lifecycle actions.
     * @param {boolean} [current=false] The heading of the current layer is already visible.
     * @return {HTMLElement} Current download card.
     * @throws {TypeError} If an artifact URL violates the owned download contract.
     */
    jobCard(job, state, current = false) {
        const card = this.element("article", "");
        card.className = "download-job";
        const oversized = job.status === "ready" && job.result?.bytes > RASTER_DOWNLOAD_MAX_BYTES;
        const status = this.element("p", oversized ? "This GeoTIFF exceeds 1 GB. Choose a smaller area." : describeJobProgress(job));
        status.setAttribute("role", "status");
        const sourceName = this.sourceName(job, state.sources);
        const actionTarget = job.area?.polygonLabel ? `${sourceName} · ${job.area.polygonLabel}` : sourceName;
        if (!current) card.append(this.element("h3", sourceName));
        card.append(status);
        if (job.area) card.append(this.element("p", describeClipArea(job.area)));
        if (job.status === "running" && job.progress.phase === "clipping" && job.progress.totalBlocks > 0) {
            const progress = this.element("progress", "");
            progress.max = job.progress.totalBlocks;
            progress.value = job.progress.completedBlocks ?? 0;
            progress.setAttribute("aria-label", "Source blocks clipped");
            card.append(progress);
        }
        if (job.error) card.append(this.element("p", job.error.detail || "Unknown error"));
        const details = this.element("details", "");
        const summary = this.element("summary", "Download details"); summary.setAttribute("data-download-action", `${job.jobId}-details`); details.append(summary);
        const identity = job.source ?? Object.values(job.sources ?? {})[0];
        if (current && identity?.variable) details.append(this.element("p", sourceName));
        if (identity) details.append(this.element("p", identity.kind === "uploadedRaster" ? "Your uploads" :
            identity.kind === "runArtifact" ? "Tool result" : identity.collectionId ? "Catalog" : "Saved raster"));
        if (job.grid) details.append(this.element("p", `${job.grid.width} × ${job.grid.height} pixels · ${describeClipCrs(job.grid.crs)}`),
            this.element("p", `GeoTIFF · original resolution · about ${formatDownloadBytes(job.grid.estimatedRawBytes)} uncompressed`));
        const actions = this.element("div", ""); actions.className = "downloads-actions";
        if (job.result && job.status === "ready") {
            const expiry = this.element("time", new Date(job.expiresAt).toLocaleString()); expiry.setAttribute("datetime", job.expiresAt);
            const size = job.result.bytes === RASTER_DOWNLOAD_MAX_BYTES ? "1 GB" : formatDownloadBytes(job.result.bytes);
            const availability = this.element("p", oversized ? "Expires " : `${size} · Expires `);
            availability.append(expiry);
            card.append(availability);
            for (const [kind, label, url] of [["result", "Download GeoTIFF", job.result.url], ["provenance", "Download source details", job.result.provenanceUrl]]) {
                if (kind === "result" && oversized) continue;
                const link = this.element("a", label);
                link.className = kind === "result" ? "primary-button" : "secondary-button";
                link.href = processingDownloadUrl(url, job.jobId, kind);
                link.setAttribute("download", "");
                link.setAttribute("aria-label", label + " for " + actionTarget);
                link.setAttribute("data-download-action", `${job.jobId}-${kind}`);
                (kind === "result" ? actions : details).append(link);
            }
        }
        const active = ACTIVE_JOB_STATES.has(job.status);
        const action = active ? "cancel" : "delete";
        const button = this.element("button", active ? "Cancel download" : "Delete result");
        button.type = "button";
        button.setAttribute("aria-label", button.textContent + " for " + actionTarget);
        button.className = "secondary-button";
        button.disabled = state.jobActions.has(job.jobId) || job.status === "cancelling";
        button.setAttribute("data-download-action", `${job.jobId}-${action}`);
        button.addEventListener("click", () => active ? this.handlers?.onCancel(job.jobId) : this.handlers?.onDelete(job.jobId));
        (active ? actions : details).append(button);
        card.append(actions, details);
        return card;
    }
}

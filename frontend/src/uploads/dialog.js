/** Manage this browser's uploaded files and their independent map layers. */
import { deleteUploadedFile, getUploadStorageSummary, UPLOAD_EXTENSIONS, uploadFile, uploadKindForFilename } from "./api.js";

/** @typedef {{polygonUploads:boolean,rasterUploads:boolean,mapContents:boolean}} UploadAvailability
 * File types visitors may add and whether they may open Map layers.
 */

const FILE_DESCRIPTIONS = {
    vector: "a polygon GeoPackage (.gpkg) or GeoJSON (.geojson, .json)",
    raster: "a single-band Byte GeoTIFF mask (.tif, .tiff)",
};

/** Present stored uploads, their shared allowance and ordinary map actions. */
export class UploadsDialog {
    /**
     * Connect the Map layers upload action to its file form and composition-owned map action.
     * @param {Object} options Browser document and upload/map operations.
     * @param {Document} options.document Browser document.
     * @param {string} options.appTitle Configured application name used in the upload policy.
     * @param {UploadAvailability} [options.availability] File and panel choices. The personal map offers all three.
     * @param {(upload:import('./api.js').UploadSummary)=>Promise<void>} options.addToMap Add an authorized upload through ordinary rendering.
     * @param {(uploadId:string)=>boolean} options.isOnMap Whether an upload already has a map layer.
     * @param {(uploadId:string)=>void} options.revealOnMap Focus the topmost retained view of this upload.
     * @param {(uploadId:string)=>void} options.removeFromMap Remove map views while keeping the uploaded file.
     * @param {(uploadId:string)=>void} options.onDeleted Remove deleted upload references from the map and its Undo.
     * @param {typeof uploadFile} [options.upload=uploadFile] Upload transport.
     * @param {typeof getUploadStorageSummary} [options.list=getUploadStorageSummary] Browser-owned files and shared allowance.
     * @param {typeof deleteUploadedFile} [options.deleteFile=deleteUploadedFile] Server-side deletion transport.
     */
    constructor({ document, appTitle, addToMap, isOnMap, revealOnMap, removeFromMap, onDeleted,
        upload = uploadFile, list = getUploadStorageSummary, deleteFile = deleteUploadedFile,
        availability = {polygonUploads: true, rasterUploads: true, mapContents: true} }) {
        this.document = document;
        this.addToMap = addToMap;
        this.isOnMap = isOnMap;
        this.removeFromMap = removeFromMap;
        this.revealOnMap = revealOnMap;
        this.onDeleted = onDeleted;
        this.upload = upload;
        this.list = list;
        this.deleteFile = deleteFile;
        this.uploads = [];
        this.rows = [];
        this.confirming = null;
        this.uploaded = null;
        this.pending = false;
        /** @type {import('./api.js').UploadStorageSummary|null} Last authoritative storage allowance. */
        this.summary = null;
        /** @type {symbol|null} Latest background toolbar-usage request. */
        this.usageRequest = null;
        /** @type {symbol|null} Identity of the list request allowed to update this dialog. */
        this.listRequest = null;
        this.trigger = document.querySelector("#upload-polygons");
        this.library = document.querySelector("#source-uploads");
        this.search = document.querySelector("#find-upload");
        this.search.addEventListener("input", () => this.filterUploads());
        this.dialog = document.createElement("dialog");
        this.dialog.className = "upload-polygons-dialog";
        this.dialog.setAttribute("aria-labelledby", "upload-polygons-heading");
        const heading = document.createElement("h2");
        heading.id = "upload-polygons-heading";
        heading.textContent = "Upload a file";
        const privacy = document.createElement("p");
        privacy.textContent = `Only this browser can access your uploads. ${appTitle} processes and stores files on its servers for up to 7 days, or until you delete them. Files in use are kept until the calculation finishes.`;
        this.usage = document.createElement("p");
        this.usage.className = "upload-storage-usage";
        this.retention = document.createElement("p");
        this.retention.hidden = true;
        const removalHelp = document.createElement("p");
        removalHelp.textContent = "Removing a layer from the map keeps its uploaded file.";
        this.uploadList = document.createElement("ul");
        this.uploadList.className = "upload-polygons-list";
        this.empty = document.createElement("p");
        this.empty.textContent = "No uploaded files yet.";
        this.retry = document.createElement("button");
        this.retry.type = "button";
        this.retry.textContent = "Retry loading uploads";
        this.retry.hidden = true;
        this.retry.addEventListener("click", () => void this.loadUploads());
        this.confirmation = document.createElement("div");
        this.confirmation.className = "upload-polygons-confirmation";
        this.confirmation.hidden = true;
        this.confirmationText = document.createElement("p");
        this.confirmationText.id = "upload-polygons-delete-help";
        this.confirmDelete = document.createElement("button");
        this.confirmDelete.type = "button";
        this.confirmDelete.textContent = "Delete uploaded file";
        this.confirmDelete.setAttribute("aria-describedby", this.confirmationText.id);
        this.confirmDelete.addEventListener("click", () => void this.deleteSelectedUpload());
        this.keep = document.createElement("button");
        this.keep.type = "button";
        this.keep.textContent = "Keep file";
        this.keep.addEventListener("click", () => {
            const row = this.rows.find(row => row.upload.id === this.confirming.upload.id);
            this.confirming = null;
            this.confirmation.hidden = true;
            this.setBusy(false);
            row.remove.focus();
        });
        this.confirmation.append(this.confirmationText, this.keep, this.confirmDelete);
        this.form = document.createElement("form");
        const fileLabel = document.createElement("label");
        fileLabel.textContent = "Choose file";
        this.file = document.createElement("input");
        this.file.type = "file";
        this.file.required = true;
        this.file.setAttribute("aria-describedby", "upload-polygons-file-help");
        fileLabel.append(this.file);
        this.fileHelp = document.createElement("p");
        this.fileHelp.id = "upload-polygons-file-help";
        this.quotaHelp = document.createElement("p");
        this.quotaHelp.hidden = true;
        const nameLabel = document.createElement("label");
        nameLabel.textContent = "Layer name";
        this.name = document.createElement("input");
        this.name.type = "text";
        this.name.required = true;
        this.name.maxLength = 200;
        this.name.pattern = ".*\\S.*";
        nameLabel.append(this.name);
        this.progress = document.createElement("progress");
        this.progress.setAttribute("aria-label", "File progress");
        this.progress.hidden = true;
        this.status = document.createElement("p");
        this.status.setAttribute("role", "status");
        this.status.setAttribute("aria-live", "polite");
        const actions = document.createElement("div");
        actions.className = "upload-polygons-actions";
        this.submit = document.createElement("button");
        this.submit.type = "submit";
        this.submit.textContent = "Upload and add to map";
        this.cancel = document.createElement("button");
        this.cancel.type = "button";
        this.cancel.className = "secondary-button";
        this.cancel.textContent = "Close";
        actions.append(this.submit, this.cancel);
        this.form.append(fileLabel, this.fileHelp, nameLabel, this.quotaHelp, actions);
        this.libraryStatus = document.createElement("p");
        this.libraryStatus.setAttribute("role", "status");
        this.library.append(this.usage, this.retention, this.uploadList, this.empty, this.retry, this.confirmation, this.libraryStatus);
        this.dialog.append(heading, privacy, removalHelp, this.form, this.progress, this.status);
        document.body.append(this.dialog);
        this.trigger.addEventListener("click", () => void this.open());
        this.file.addEventListener("change", () => {
            const selected = this.file.files[0];
            this.name.value = selected ? selected.name.replace(/\.(gpkg|geojson|json|tiff?)$/i, "").slice(0, 200) : "";
        });
        this.form.addEventListener("submit", event => {
            event.preventDefault();
            void this.uploadAndAdd();
        });
        this.cancel.addEventListener("click", () => this.dialog.close());
        this.dialog.addEventListener("cancel", event => { if (this.pending) event.preventDefault(); });
        this.dialog.addEventListener("close", () => {
            // Native close events can arrive after the dialog has reopened.
            if (this.dialog.open) return;
            this.trigger.focus();
        });
        this.setAvailability(availability);
    }

    /** Offer the map's allowed file types in the picker, upload list and map actions.
     * @param {UploadAvailability} availability Resolved file and panel choices for this map.
     * @return {void}
     */
    setAvailability({polygonUploads, rasterUploads, mapContents}) {
        this.allowedKinds = [];
        if (polygonUploads) this.allowedKinds.push("vector");
        if (rasterUploads) this.allowedKinds.push("raster");
        this.mapContents = mapContents;
        this.file.accept = this.allowedKinds.flatMap(kind => UPLOAD_EXTENSIONS[kind]).join(",");
        const formats = this.allowedKinds.map(kind => FILE_DESCRIPTIONS[kind]);
        this.filePrompt = formats.length ? `Choose ${formats.join(" or ")}.` : "File uploads are turned off for this map.";
        this.formatHelp = this.filePrompt + (rasterUploads ? " A value of 1 includes a cell. Values of 0 and NoData exclude it." : "");
        this.fileHelp.textContent = this.formatHelp;
        if (this.confirming && !this.allowedKinds.includes(this.confirming.upload.kind)) {
            this.confirming = null;
            this.confirmation.hidden = true;
        }
        const selected = this.file.files[0];
        if (this.dialog.open && (!formats.length || (selected && !this.allowedKinds.includes(uploadKindForFilename(selected.name))))) {
            this.dialog.close();
        }
        if (this.summary) this.applySummary(this.summary);
        else this.renderUploads();
        this.setBusy(this.pending);
    }

    /** Open the file form and refresh this browser's stored uploads. @return {Promise<void>} Completion after listing or a visible error. */
    async open() {
        if (!this.allowedKinds.length) return;
        this.uploaded = null;
        this.confirming = null;
        this.confirmation.hidden = true;
        this.file.value = "";
        this.name.value = "";
        this.message("");
        this.setBusy(false);
        this.dialog.showModal();
        (this.file.disabled ? this.cancel : this.file).focus();
        if (!this.summary) await this.loadUploads();
    }

    /**
     * Refresh the inline file list unless a file action or its confirmation is in progress.
     * @return {Promise<void>} Completion with current list errors available for retry.
     */
    async loadUploads() {
        if (this.pending || this.confirming !== null) return;
        this.usageRequest = null;
        const request = Symbol("upload-list");
        this.listRequest = request;
        this.retry.hidden = true;
        this.empty.hidden = true;
        this.setBusy(false);
        this.message("Loading your uploads…");
        try {
            const summary = await this.list();
            if (this.listRequest !== request) return;
            this.applySummary(summary);
            this.message("");
        } catch (error) {
            if (this.listRequest !== request) return;
            this.summary = null;
            this.trigger.textContent = "Upload a file";
            this.message(error.message, true);
            this.retry.hidden = false;
        } finally {
            if (this.listRequest === request) {
                this.listRequest = null;
                this.setBusy(false);
            }
        }
    }

    /**
     * Refresh the toolbar count and the open form's upload allowance without blocking map actions.
     * A newer manager request or mutation makes an older response irrelevant.
     * @return {Promise<boolean>} Whether the current server allowance was loaded.
     */
    async refreshUsage() {
        const request = Symbol("upload-usage");
        this.usageRequest = request;
        try {
            const summary = await this.list();
            if (this.usageRequest !== request) return false;
            this.applySummary(summary);
            return true;
        } catch {
            if (this.usageRequest !== request) return false;
            this.summary = null;
            this.trigger.textContent = "Upload a file";
            this.usage.textContent = "Storage usage is unavailable. Reopen Your uploads to refresh it.";
            return false;
        } finally {
            if (this.usageRequest === request) {
                this.usageRequest = null;
                this.setBusy(this.pending);
            }
        }
    }

    /**
     * Present server-owned counts, byte limits and files still needed by calculations.
     * @param {import('./api.js').UploadStorageSummary} summary Validated upload API response.
     * @return {void}
     */
    applySummary(summary) {
        this.summary = summary;
        this.uploads = summary.uploads;
        this.renderUploads();
        this.trigger.textContent = "Upload a file";
        this.usage.textContent = `${summary.used_files} of ${summary.max_files} files used · ${formatUploadBytes(summary.used_bytes)} of ${formatUploadBytes(summary.max_bytes)}`;
        const pendingFiles = summary.used_files - summary.uploads.length - summary.retained_files;
        this.retention.hidden = summary.retained_files === 0 && pendingFiles === 0;
        this.retention.textContent = [
            ...(summary.retained_files ? [`${summary.retained_files} deleted or expired file${summary.retained_files === 1 ? " is" : "s are"} still used by calculations. Those slots become available when the calculations stop.`] : []),
            ...(pendingFiles ? [`${pendingFiles} file${pendingFiles === 1 ? " is" : "s are"} being uploaded or removed and still ${pendingFiles === 1 ? "uses a slot" : "use slots"}.`] : []),
        ].join(" ");
        const advice = this.rows.length ? "Delete an uploaded file in Your uploads to make room."
            : this.uploads.length ? "Open Your uploads on your own map to manage files hidden here."
            : summary.retained_files ? "Try again when the calculations finish."
            : "Try again when uploads or removals finish.";
        this.quotaHelp.textContent = "You've reached the upload limit. " + advice;
        this.fileHelp.textContent = `${this.formatHelp} Up to ${formatUploadBytes(summary.max_file_bytes)} per file.`;
    }

    /** Render stored uploads with separate map and file actions. @return {void} */
    renderUploads() {
        this.uploadList.replaceChildren();
        const files = this.uploads.filter(upload => this.allowedKinds.includes(upload.kind));
        const counts = new Map();
        for (const file of files) counts.set(file.name, (counts.get(file.name) ?? 0) + 1);
        const copies = new Map();
        this.rows = files.map(upload => {
            const count = counts.get(upload.name);
            const copy = (copies.get(upload.name) ?? 0) + 1;
            copies.set(upload.name, copy);
            const label = count === 1 ? upload.name
                : `${upload.name} · File ${copy} of ${count} · Saved ${new Date(upload.created_at).toLocaleString()}`;
            const row = this.document.createElement("li");
            const name = this.document.createElement("strong");
            name.textContent = label;
            const description = this.document.createElement("p");
            description.className = "upload-file-description";
            description.textContent = `${upload.kind === "raster" ? "Raster mask" : "Polygons"} · ${formatUploadBytes(upload.size_bytes)} · Expires ${new Date(upload.expires_at).toLocaleString()}`;
            const actions = this.document.createElement("div");
            actions.className = "upload-polygons-actions";
            const add = this.document.createElement("button");
            add.type = "button";
            const reveal = this.document.createElement("button");
            reveal.type = "button";
            reveal.textContent = "Show in Map layers";
            reveal.setAttribute("aria-label", `Show in Map layers: ${label}`);
            reveal.addEventListener("click", () => this.revealOnMap(upload.id));
            const included = this.document.createElement("span");
            included.className = "catalog-on-map"; included.textContent = "✓ On map";
            add.addEventListener("click", () => {
                if (this.isOnMap(upload.id)) {
                    this.removeFromMap(upload.id);
                    this.syncMapActions();
                    this.message("");
                    this.rows.find(row => row.upload.id === upload.id).add.focus();
                } else void this.addExistingUpload(upload);
            });
            const remove = this.document.createElement("button");
            remove.type = "button";
            remove.textContent = "Delete uploaded file";
            remove.setAttribute("aria-label", `Delete uploaded file: ${label}`);
            remove.addEventListener("click", () => {
                this.confirming = {upload, label};
                this.confirmationText.textContent = `Delete “${label}” from the server? It will be removed from this map and cannot be reopened from saved maps. Calculations already submitted can finish. This cannot be undone.`;
                this.confirmation.hidden = false;
                this.setBusy(false);
                this.keep.focus();
            });
            actions.append(included, reveal, add, remove);
            row.append(name, description, actions);
            this.uploadList.append(row);
            return { upload, label, row, add, reveal, included, remove };
        });
        this.syncMapActions();
        this.filterUploads();
    }

    /** Update membership in place even when a layer is changed from a different workspace.
     * @return {void}
     */
    syncMapActions() {
        for (const {upload, label, add, reveal, included} of this.rows) {
            const onMap = this.isOnMap(upload.id);
            included.hidden = !onMap;
            reveal.hidden = !onMap || !this.mapContents;
            add.textContent = onMap ? "Remove from map" : "Add to map";
            add.classList.toggle("layer-remove-action", onMap);
            add.setAttribute("aria-label", `${add.textContent}: ${label}`);
        }
    }

    /** Filter stored file names on this device without searching the catalog.
     * @return {void}
     */
    filterUploads() {
        const query = this.search.value.trim().toLocaleLowerCase();
        for (const {row, upload} of this.rows) row.hidden = !upload.name.toLocaleLowerCase().includes(query);
        this.empty.hidden = this.rows.some(({row}) => !row.hidden);
        const hiddenKind = this.allowedKinds.includes("vector") ? "raster masks" : "polygon files";
        this.empty.textContent = query ? "No matching uploads."
            : this.uploads.length ? `This map doesn’t show your uploaded ${hiddenKind}.`
            : this.summary?.used_files ? "No files available to add." : "No uploaded files yet.";
    }

    /**
     * Reopen an existing upload through the ordinary map action without sending its file again.
     * @param {import('./api.js').UploadSummary} upload File listed for this browser.
     * @return {Promise<void>} Completion after adding the layer or displaying an error.
     */
    async addExistingUpload(upload) {
        this.setBusy(true);
        this.message("Adding layer to map…");
        try {
            await this.addToMap(upload);
            this.syncMapActions();
            this.message("");
        } catch (error) {
            this.message(error.message, true);
        } finally {
            this.setBusy(false);
        }
    }

    /** Delete the confirmed file, then remove its map references after server success. @return {Promise<void>} Completion with failure retaining the file's list row and map layer. */
    async deleteSelectedUpload() {
        this.usageRequest = null;
        const {upload, label} = this.confirming;
        const hadConfirmationFocus = this.confirmation.contains(this.document.activeElement);
        this.setBusy(true);
        this.message(`Deleting ${label}…`);
        try {
            await this.deleteFile(upload);
            this.onDeleted(upload.id);
            this.uploads = this.uploads.filter(candidate => candidate.id !== upload.id);
            this.confirming = null;
            this.confirmation.hidden = true;
            if (!await this.refreshUsage()) this.renderUploads();
            this.message(`${label} was removed from Your uploads.`);
        } catch (error) {
            this.message(error.message, true);
        } finally {
            this.setBusy(false);
            if (this.confirming === null && hadConfirmationFocus &&
                (this.confirmation.contains(this.document.activeElement) || this.document.activeElement === this.document.body)) {
                const nextRow = this.rows.find(({row}) => !row.hidden);
                (nextRow?.add ?? (this.search.value ? this.search : this.trigger)).focus();
            }
        }
    }

    /**
     * Add the chosen file to the map as soon as it is admitted. Refresh storage counts independently.
     * @return {Promise<void>} Resolves after map attachment or a visible error. A map retry reuses the admitted file.
     */
    async uploadAndAdd() {
        const kind = uploadKindForFilename(this.file.files[0].name);
        if (!this.allowedKinds.includes(kind)) {
            this.message(this.filePrompt, true);
            return;
        }
        this.setBusy(true);
        try {
            if (this.uploaded === null) {
                this.usageRequest = null;
                this.message("Uploading file…");
                this.uploaded = await this.upload(this.file.files[0], this.name.value.trim());
                void this.refreshUsage();
            }
            if (!this.allowedKinds.includes(kind)) return;
            this.message("Adding layer to map…");
            await this.addToMap(this.uploaded);
            this.dialog.close();
        } catch (error) {
            this.message(this.uploaded === null ? error.message
                : `File uploaded. Couldn’t add it to the map. ${error.message}`, true);
            if (this.uploaded === null) {
                this.summary = null;
                this.usage.textContent = "Checking upload storage…";
                void this.refreshUsage();
            }
        } finally {
            this.setBusy(false);
        }
    }

    /**
     * Show progress or an actionable failure inside the retained form.
     * @param {string} text User-facing message.
     * @param {boolean} [error=false] Whether to emphasize a failure.
     * @return {void}
     */
    message(text, error = false) {
        this.libraryStatus.textContent = text;
        this.status.textContent = text;
        this.status.classList.toggle("is-error", error);
    }

    /**
     * Prevent conflicting file actions; only upload, deletion or map admission blocks dismissal.
     * @param {boolean} busy Whether an upload, deletion or map admission is pending.
     * @return {void}
     */
    setBusy(busy) {
        this.pending = busy;
        const working = busy || this.listRequest !== null;
        const blocked = working || this.confirming !== null;
        const full = this.summary !== null && this.summary.used_files >= this.summary.max_files;
        const unavailable = this.summary === null;
        this.quotaHelp.hidden = !full;
        this.file.disabled = this.name.disabled = blocked || this.uploaded !== null || full || unavailable;
        this.submit.disabled = blocked || this.uploaded === null && (full || unavailable);
        this.trigger.disabled = !this.allowedKinds.length || busy || this.confirming !== null;
        this.cancel.disabled = busy;
        this.retry.disabled = blocked;
        this.confirmDelete.disabled = this.keep.disabled = busy;
        for (const row of this.rows) {
            row.add.disabled = blocked;
            row.remove.disabled = blocked;
            row.reveal.disabled = blocked;
        }
        this.progress.hidden = !working;
        this.dialog.setAttribute("aria-busy", String(working));
        this.submit.textContent = this.uploaded === null ? "Upload and add to map" : "Retry adding to map";
    }
}

/**
 * Format upload storage in binary units matching the server's configured limits.
 * @param {number} bytes File size or storage allowance.
 * @return {string} Readable byte, KiB or MiB quantity.
 */
function formatUploadBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toLocaleString(undefined, {maximumFractionDigits: 1})} KiB`;
    return `${(bytes / (1024 * 1024)).toLocaleString(undefined, {maximumFractionDigits: 1})} MiB`;
}

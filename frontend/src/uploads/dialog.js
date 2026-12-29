/** Manage this browser's uploaded files and their independent map layers. */
import { UploadRow, formatUploadBytes } from "./file-row.js";
import { deleteUploadedFile, getUploadStorageSummary, UPLOAD_EXTENSIONS, UploadUnavailableError, uploadFile, uploadKindForFilename } from "./api.js";

/** @typedef {{polygonUploads:boolean,rasterUploads:boolean,mapContents:boolean}} UploadAvailability
 * File types visitors may add and whether they may open Map layers.
 */

const FILE_DESCRIPTIONS = {
    vector: {
        label: "Polygons",
        help: "GeoPackage (.gpkg) with one layer and a coordinate reference system. GeoJSON (.geojson, .json) converts to GeoPackage and may take more space.",
    },
    raster: {
        label: "Raster mask",
        help: "Georeferenced single-band Byte GeoTIFF (.tif, .tiff). Use 1 to include cells and 0 to exclude them. NoData is ignored.",
    },
};

/** Present stored uploads, their shared allowance and ordinary map actions. */
export class UploadsDialog {
    /**
     * Connect Your uploads to its file form and composition-owned map action.
     * @param {Object} options Browser document and upload/map operations.
     * @param {Document} options.document Browser document.
     * @param {string} options.appTitle Configured application name used in the upload policy.
     * @param {UploadAvailability} [options.availability] File and panel choices. The personal map offers all three.
     * @param {(upload:import('./api.js').UploadSummary)=>Promise<void>} options.addToMap Add an authorized upload through ordinary rendering.
     * @param {()=>Map<string, import("./file-row.js").UploadMapCopy[]>} options.mapCopies Layers grouped by upload ID.
     * @param {(key:string)=>void} options.revealOnMap Focus a specific retained copy.
     * @param {(key:string)=>boolean} options.removeFromMap Remove one permitted, browser-owned map copy.
     * @param {(uploadId:string)=>void} options.onDeleted Remove deleted upload references from the map and its Undo.
     * @param {typeof uploadFile} [options.upload=uploadFile] Upload transport.
     * @param {typeof getUploadStorageSummary} [options.list=getUploadStorageSummary] Browser-owned files and shared allowance.
     * @param {typeof deleteUploadedFile} [options.deleteFile=deleteUploadedFile] Server-side deletion transport.
     */
    constructor({ document, appTitle, addToMap, mapCopies, revealOnMap, removeFromMap, onDeleted,
        upload = uploadFile, list = getUploadStorageSummary, deleteFile = deleteUploadedFile,
        availability = {polygonUploads: true, rasterUploads: true, mapContents: true} }) {
        this.document = document;
        this.addToMap = addToMap;
        this.mapCopies = mapCopies;
        this.removeFromMap = removeFromMap;
        this.revealOnMap = revealOnMap;
        this.onDeleted = onDeleted;
        this.upload = upload;
        this.list = list;
        this.deleteFile = deleteFile;
        this.uploads = [];
        /** @type {UploadRow[]} Files permitted by the current map. */
        this.rows = [];
        /** @type {string|null} Stored file that needs only another map request. */
        this.failedAdd = null;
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
        this.refresh = document.querySelector("#refresh-uploads");
        this.refresh.addEventListener("click", () => void this.loadUploads());
        this.search.addEventListener("input", () => this.filterUploads());
        this.dialog = document.createElement("dialog");
        this.dialog.className = "upload-polygons-dialog";
        this.dialog.setAttribute("aria-labelledby", "upload-polygons-heading");
        this.heading = document.createElement("h2");
        this.heading.id = "upload-polygons-heading";
        this.privacy = document.createElement("p");
        this.privacy.textContent = `Only this browser can access your uploads. ${appTitle} stores them on its servers for 7 days unless you delete them sooner. Calculations keep the files they need until they finish.`;
        const storage = document.createElement("details");
        storage.className = "upload-storage";
        this.usage = document.createElement("summary");
        const policy = document.createElement("p");
        policy.textContent = "Only this browser can open your files. They expire after 7 days, even in saved maps. Add a file to the map to use it in compatible tools. Removing a layer keeps the file.";
        storage.append(this.usage, policy);
        this.retention = document.createElement("p");
        this.retention.hidden = true;
        this.uploadList = document.createElement("ul");
        this.uploadList.className = "upload-polygons-list";
        this.empty = document.createElement("p");
        this.empty.textContent = "No uploaded files yet.";
        this.retry = document.createElement("button");
        this.retry.type = "button";
        this.retry.textContent = "Retry loading uploads";
        this.retry.hidden = true;
        this.retry.addEventListener("click", () => void this.loadUploads());
        this.confirmation = document.createElement("dialog");
        this.confirmation.className = "upload-polygons-confirmation";
        this.confirmation.hidden = true;
        this.confirmation.setAttribute("aria-labelledby", "upload-delete-heading");
        this.confirmation.setAttribute("aria-describedby", "upload-polygons-delete-help");
        this.deleteHeading = document.createElement("h2");
        this.deleteHeading.id = "upload-delete-heading";
        this.deleteStatus = document.createElement("p");
        this.deleteStatus.setAttribute("role", "status");
        this.confirmationText = document.createElement("p");
        this.confirmationText.id = "upload-polygons-delete-help";
        this.confirmDelete = document.createElement("button");
        this.confirmDelete.type = "button";
        this.confirmDelete.textContent = "Delete file";
        this.confirmDelete.setAttribute("aria-describedby", this.confirmationText.id);
        this.confirmDelete.addEventListener("click", () => void this.deleteSelectedUpload());
        this.keep = document.createElement("button");
        this.keep.type = "button";
        this.keep.textContent = "Keep file";
        this.keep.addEventListener("click", () => this.cancelDeletion());
        this.confirmation.addEventListener("keydown", event => {
            // Keep the native cancellation inside the dialog, away from the panel's Escape shortcut.
            if (event.key === "Escape") event.stopPropagation();
        });
        this.confirmation.addEventListener("cancel", event => {
            event.preventDefault();
            if (!this.pending) this.cancelDeletion();
        });
        const decision = document.createElement("div");
        decision.className = "upload-polygons-actions";
        decision.append(this.keep, this.confirmDelete);
        this.confirmation.append(this.deleteHeading, this.confirmationText, this.deleteStatus, decision);
        this.form = document.createElement("form");
        const fileLabel = document.createElement("label");
        fileLabel.textContent = "File";
        this.file = document.createElement("input");
        this.file.type = "file";
        this.file.required = true;
        this.form.noValidate = true;
        this.file.setAttribute("aria-describedby", "upload-polygons-file-help upload-limits");
        fileLabel.append(this.file);
        this.fileHelp = document.createElement("dl");
        this.fileHelp.id = "upload-polygons-file-help";
        this.limits = document.createElement("p");
        this.limits.id = "upload-limits";
        this.quotaHelp = document.createElement("p");
        this.quotaHelp.className = "upload-limit-notice";
        this.quotaHelp.hidden = true;
        const nameLabel = document.createElement("label");
        nameLabel.textContent = "Name in Your uploads and Map layers";
        this.name = document.createElement("input");
        this.name.type = "text";
        this.name.required = true;
        this.name.maxLength = 200;
        nameLabel.append(this.name);
        this.progress = document.createElement("progress");
        this.progress.setAttribute("aria-label", "Upload progress");
        this.progress.hidden = true;
        this.status = document.createElement("p");
        this.status.setAttribute("role", "status");
        this.status.id = "upload-form-status";
        this.file.setAttribute("aria-errormessage", this.status.id);
        this.name.setAttribute("aria-errormessage", this.status.id);
        const actions = document.createElement("div");
        actions.className = "upload-polygons-actions";
        this.submit = document.createElement("button");
        this.submit.type = "submit";
        this.submit.textContent = "Upload and add to map";
        this.cancel = document.createElement("button");
        this.cancel.type = "button";
        this.cancel.textContent = "Cancel";
        this.retryForm = document.createElement("button");
        this.retryForm.type = "button";
        this.retryForm.textContent = "Retry loading uploads";
        this.retryForm.addEventListener("click", () => void this.loadUploads());
        actions.append(this.cancel, this.retryForm, this.submit);
        this.fields = document.createElement("div");
        this.fields.className = "upload-fields";
        this.fields.append(fileLabel, this.fileHelp, this.limits, nameLabel, this.privacy);
        this.form.append(this.quotaHelp, this.fields, this.progress, this.status, actions);
        this.libraryStatus = document.createElement("p");
        this.libraryStatus.setAttribute("role", "status");
        this.library.append(storage, this.retention, this.libraryStatus, this.retry, this.empty, this.uploadList, this.confirmation);
        this.dialog.append(this.heading, this.form);
        document.body.append(this.dialog);
        this.trigger.addEventListener("click", () => void this.open());
        this.file.addEventListener("change", () => {
            const selected = this.file.files[0];
            this.name.value = selected ? selected.name.replace(/\.(gpkg|geojson|json|tiff?)$/i, "").slice(0, 200) : "";
            this.updateFileHelp();
            if (this.summary) this.message("");
            this.file.setAttribute("aria-invalid", "false");
            this.name.setAttribute("aria-invalid", "false");
        });
        this.name.addEventListener("input", () => {
            if (this.name.getAttribute("aria-invalid") === "true") {
                this.name.setAttribute("aria-invalid", "false");
                this.message("");
            }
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
            if (this.uploaded === null) this.libraryStatus.textContent = "";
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
        this.updateFileHelp();
        if (this.confirming && !this.allowedKinds.includes(this.confirming.upload.kind)) {
            this.confirming = null;
            this.confirmation.close();
            this.confirmation.hidden = true;
        }
        const selected = this.file.files[0];
        if (!this.allowedKinds.length || (selected && !this.allowedKinds.includes(uploadKindForFilename(selected.name)))) {
            this.uploaded = null;
            if (this.dialog.open) this.dialog.close();
        }
        this.message("");
        if (this.summary) this.applySummary(this.summary);
        else this.renderUploads();
        this.setBusy(this.pending);
    }

    /** Explain only permitted formats and the selected file's conversion or mask rules.
     * @return {void}
     */
    updateFileHelp() {
        const file = this.file.files[0];
        const kind = file && uploadKindForFilename(file.name);
        const types = this.allowedKinds.includes(kind) ? [kind] : this.allowedKinds;
        this.fileHelp.replaceChildren();
        for (const type of types) {
            const heading = this.document.createElement("dt");
            heading.textContent = FILE_DESCRIPTIONS[type].label;
            const help = this.document.createElement("dd");
            help.textContent = FILE_DESCRIPTIONS[type].help;
            this.fileHelp.append(heading, help);
        }
        if (!this.summary) {
            this.limits.textContent = "";
            return;
        }
        const {max_file_bytes, used_bytes, max_bytes} = this.summary;
        this.limits.textContent = [
            ...(file ? [`${formatUploadBytes(file.size)} selected`] : []),
            `${formatUploadBytes(max_file_bytes)} per file`,
            `${formatUploadBytes(Math.max(0, max_bytes - used_bytes))} available`,
        ].join(" · ");
    }

    /** Open the file form and refresh this browser's stored uploads. @return {Promise<void>} Completion after listing or a visible error. */
    async open() {
        if (!this.allowedKinds.length || this.pending || this.confirming) return;
        this.uploaded = null;
        this.file.value = "";
        this.name.value = "";
        this.updateFileHelp();
        this.file.setAttribute("aria-invalid", "false");
        this.name.setAttribute("aria-invalid", "false");
        this.message("");
        this.setBusy(false);
        this.dialog.showModal();
        (this.file.disabled ? this.cancel : this.file).focus();
        if (!this.summary) await this.loadUploads();
    }

    /**
     * Refresh the inline file list unless a file action or its confirmation is in progress.
     * @param {string} [uploadId] Focus this exact file after following Manage upload from a layer.
     * @return {Promise<void>} Completion with current list errors available for retry.
     */
    async loadUploads(uploadId) {
        if (this.pending || this.confirming !== null) return;
        this.usageRequest = null;
        const invoker = this.document.activeElement;
        const query = this.search.value;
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
            if (uploadId && this.search.value === query && this.document.activeElement === this.search && !this.library.hidden) {
                const row = this.rows.find(candidate => candidate.upload.id === uploadId);
                if (!row) this.message("This file is no longer in Your uploads.", true);
                else {
                    if (row.row.hidden) {
                        this.search.value = "";
                        this.filterUploads();
                    }
                    row.more.focus();
                }
            }
        } catch (error) {
            if (this.listRequest !== request) return;
            this.summary = null;
            this.usage.textContent = "Storage usage is unavailable.";
            this.message(error.message, true);
            this.retry.hidden = false;
        } finally {
            if (this.listRequest === request) {
                this.listRequest = null;
                this.setBusy(false);
                if (this.document.activeElement === this.document.body) {
                    if (invoker === this.retryForm && this.dialog.open) {
                        (this.retryForm.hidden ? (this.file.disabled ? this.cancel : this.file) : this.retryForm).focus();
                    } else if ((invoker === this.refresh || invoker === this.retry) && !this.library.hidden && !this.dialog.open) {
                        (this.retry.hidden ? this.refresh : this.retry).focus();
                    }
                }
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
            this.usage.textContent = "Storage usage is unavailable. Refresh uploads to try again.";
            this.retry.hidden = false;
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
        this.retry.hidden = true;
        const allowance = `${summary.used_files} of ${summary.max_files} file${summary.max_files === 1 ? "" : "s"} used`;
        this.usage.textContent = `${allowance} · ${formatUploadBytes(summary.used_bytes)} of ${formatUploadBytes(summary.max_bytes)}`;
        const pendingFiles = summary.used_files - summary.uploads.length - summary.retained_files;
        const hiddenFiles = summary.uploads.length - this.rows.length;
        this.retention.hidden = !summary.retained_files && !pendingFiles && !hiddenFiles;
        this.retention.textContent = [
            ...(hiddenFiles ? [`Storage includes ${hiddenFiles} file${hiddenFiles === 1 ? "" : "s"} unavailable on this map.`] : []),
            ...(summary.retained_files ? [`${summary.retained_files} deleted or expired file${summary.retained_files === 1 ? " is" : "s are"} still used by calculations. Storage becomes available when the calculations finish.`] : []),
            ...(pendingFiles ? [`${pendingFiles} file${pendingFiles === 1 ? " is" : "s are"} being uploaded or removed and still ${pendingFiles === 1 ? "uses a slot" : "use slots"}.`] : []),
        ].join(" ");
        const advice = this.rows.length ? "Delete an uploaded file in Your uploads to make room."
            : this.uploads.length ? "Open Your uploads on your own map to manage files hidden here."
            : summary.retained_files ? "Try again when the calculations finish."
            : "Try again when uploads or removals finish.";
        const limit = summary.used_files >= summary.max_files ? allowance : "Storage is full";
        this.quotaHelp.textContent = `You’ve reached the upload limit. ${limit}. ${advice}`;
        this.updateFileHelp();
    }

    /** Render stored uploads with separate map and file actions. @return {void} */
    renderUploads() {
        const position = this.uploadList.scrollTop;
        const expanded = new Set(this.rows.filter(row => !row.commands.hidden).map(row => row.upload.id));
        this.uploadList.replaceChildren();
        const files = this.uploads.filter(upload => this.allowedKinds.includes(upload.kind));
        const counts = new Map();
        for (const file of files) counts.set(file.name, (counts.get(file.name) ?? 0) + 1);
        const occurrences = new Map();
        this.rows = files.map(upload => {
            const count = counts.get(upload.name);
            const ordinal = (occurrences.get(upload.name) ?? 0) + 1;
            occurrences.set(upload.name, ordinal);
            const label = count === 1 ? upload.name
                : `${upload.name} · File ${ordinal} of ${count} · Uploaded ${new Date(upload.created_at).toLocaleString()}`;
            const row = new UploadRow(this.document, upload, label, {
                add: () => void this.addExistingUpload(upload),
                reveal: this.mapContents ? key => this.revealOnMap(key) : null,
                removeFromMap: key => {
                    if (this.removeFromMap(key)) {
                        this.syncMapActions();
                        this.message("");
                        row.expand(false);
                        (row.add.hidden ? row.more : row.add).focus();
                    }
                },
                confirm: () => this.confirmDeletion(row),
            });
            if (expanded.has(upload.id)) row.expand(true, false);
            this.uploadList.append(row.row);
            return row;
        });
        this.syncMapActions();
        this.filterUploads();
        this.uploadList.scrollTop = position;
    }

    /** Update all file memberships from a single snapshot, including hidden copies.
     * @return {void}
     */
    syncMapActions() {
        if (!this.rows.length) return;
        const copies = this.mapCopies();
        for (const row of this.rows) row.setCopies(copies.get(row.upload.id) ?? []);
    }

    /** Ask about the named private file before deleting any of its map copies.
     * @param {UploadRow} row Invoking file and logical focus destination.
     * @return {void}
     */
    confirmDeletion(row) {
        this.confirming = row;
        this.deleteHeading.textContent = `Delete “${row.label}”?`;
        this.confirmationText.textContent = "This deletes the file from the server and removes all its layers from this map. Saved maps can’t reopen it. Calculations already submitted can finish. The file counts toward storage until then. You can’t undo deletion.";
        this.deleteStatus.textContent = "";
        this.deleteStatus.className = "";
        this.confirmation.hidden = false;
        this.setBusy(false);
        this.confirmation.showModal();
        this.keep.focus();
    }

    /** Return to the same file without changing layer membership, storage or search.
     * @return {void}
     */
    cancelDeletion() {
        const id = this.confirming.upload.id;
        this.confirming = null;
        this.confirmation.close();
        this.confirmation.hidden = true;
        this.setBusy(false);
        const row = this.rows.find(candidate => candidate.upload.id === id);
        if (row && !row.row.hidden) (row.commands.hidden ? row.more : row.deleteFile).focus();
        else this.search.focus();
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
        const row = this.rows.find(candidate => candidate.upload.id === upload.id);
        if (this.pending || !row || row.add.hidden || row.add.disabled) return;
        const hadFocus = this.document.activeElement === row.add;
        this.setBusy(true);
        this.message(`Adding “${row.label}” to the map…`);
        try {
            await this.addToMap(upload);
            if (this.failedAdd === upload.id) this.failedAdd = null;
            this.syncMapActions();
            this.message("");
        } catch (error) {
            if (this.allowedKinds.includes(upload.kind)) this.showMapFailure(upload, error);
        } finally {
            this.setBusy(false);
            if (hadFocus && (this.document.activeElement === this.document.body || this.document.activeElement === row.add)
                && !row.row.hidden && !this.library.hidden) (row.add.hidden ? row.more : row.add).focus();
        }
    }

    /** Explain a map failure without suggesting another upload of the stored file.
     * @param {import("./api.js").UploadSummary} upload Accepted file that could not be mapped.
     * @param {Error & {status?:number}} error Metadata or rendering failure.
     * @return {void}
     */
    showMapFailure(upload, error) {
        if (error instanceof UploadUnavailableError) {
            this.uploaded = null;
            this.failedAdd = null;
            this.message(error.message, true);
            void this.refreshUsage();
            return;
        }
        this.failedAdd = upload.id;
        const reason = error.status === 502 ? "The map service returned HTTP 502." : error.message;
        this.message(`“${upload.name}” is in Your uploads. Couldn’t add it to the map. ${reason} Retry now or later without uploading again.`, true);
    }

    /** Delete the confirmed file, then remove its map references after server success. @return {Promise<void>} Completion with failure retaining the file's list row and map layer. */
    async deleteSelectedUpload() {
        if (!this.confirming || this.pending) return;
        this.usageRequest = null;
        const {upload, label} = this.confirming;
        const hadConfirmationFocus = this.confirmation.contains(this.document.activeElement);
        this.setBusy(true);
        this.deleteStatus.className = "";
        this.deleteStatus.textContent = "Deleting file…";
        try {
            await this.deleteFile(upload);
            this.onDeleted(upload.id);
            if (this.failedAdd === upload.id) this.failedAdd = null;
            this.uploads = this.uploads.filter(candidate => candidate.id !== upload.id);
            this.confirming = null;
            this.confirmation.close();
            this.confirmation.hidden = true;
            if (!await this.refreshUsage()) this.renderUploads();
            if (this.allowedKinds.includes(upload.kind)) this.message(`Deleted “${label}” from Your uploads.`);
        } catch (error) {
            if (this.confirming) {
                this.deleteStatus.textContent = error.message;
                this.deleteStatus.className = "is-error";
            }
        } finally {
            this.setBusy(false);
            if (this.confirming && hadConfirmationFocus) this.keep.focus();
            if (this.confirming === null && hadConfirmationFocus &&
                (this.confirmation.contains(this.document.activeElement) || this.document.activeElement === this.document.body)) {
                const nextRow = this.rows.find(({row}) => !row.hidden);
                const nextControl = nextRow?.add.hidden ? nextRow.more : nextRow?.add;
                (nextControl ?? (this.search.value ? this.search : this.trigger)).focus();
            }
        }
    }

    /** Mark and focus the first invalid input before sending any bytes.
     * @param {File|undefined} file Browser selection, if any.
     * @return {boolean} Whether the server can be asked to validate the file and name.
     */
    validateSelection(file) {
        const fileError = !file || !this.allowedKinds.includes(uploadKindForFilename(file.name))
            ? "Choose a file in one of the listed formats."
            : !file.size ? "This file is empty. Choose a file that contains data."
            : file.size > this.summary.max_file_bytes ? `Choose a file no larger than ${formatUploadBytes(this.summary.max_file_bytes)}.`
            : "";
        if (!fileError && this.name.value.trim()) return true;
        const field = fileError ? this.file : this.name;
        field.setAttribute("aria-invalid", "true");
        this.message(fileError || "Enter a name for the file and layer.", true);
        field.focus();
        return false;
    }

    /**
     * Add the chosen file to the map as soon as it is admitted. Refresh storage counts independently.
     * @return {Promise<void>} Resolves after map attachment or a visible error. A map retry reuses the admitted file.
     */
    async uploadAndAdd() {
        if (this.submit.disabled) return;
        const file = this.file.files[0];
        if (this.uploaded === null && !this.validateSelection(file)) return;
        try {
            if (this.uploaded === null) {
                this.setBusy(true);
                this.usageRequest = null;
                this.message("Uploading file…");
                const accepted = await this.upload(file, this.name.value.trim());
                void this.refreshUsage();
                if (!this.dialog.open || !this.allowedKinds.includes(uploadKindForFilename(file.name))) return;
                this.uploaded = accepted;
            }
            this.setBusy(true);
            this.message("Adding layer to map…");
            await this.addToMap(this.uploaded);
            if (this.dialog.open) {
                if (this.failedAdd === this.uploaded.id) this.failedAdd = null;
                const name = this.uploaded.name;
                this.message(name.toLocaleLowerCase().includes(this.search.value.trim().toLocaleLowerCase()) ? ""
                    : `Added “${name}” to the map. Clear your search to see the file here.`);
                this.dialog.close();
            }
        } catch (error) {
            if (!this.dialog.open) return;
            if (this.uploaded !== null) {
                this.showMapFailure(this.uploaded, error);
            } else {
                this.message(error.message, true);
                this.summary = null;
                this.usage.textContent = "Checking upload storage…";
                void this.refreshUsage();
            }
        } finally {
            this.setBusy(false);
            if (this.dialog.open && this.uploaded) this.submit.focus();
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
        this.libraryStatus.classList.toggle("is-error", error);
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
        const full = this.summary !== null && (this.summary.used_files >= this.summary.max_files ||
            this.summary.used_bytes >= this.summary.max_bytes);
        const unavailable = this.summary === null;
        this.heading.textContent = this.uploaded === null ? "Upload a file" : "File uploaded";
        this.fields.hidden = this.uploaded !== null;
        this.quotaHelp.hidden = !full || this.uploaded !== null;
        this.refresh.disabled = blocked;
        this.retryForm.hidden = this.retry.hidden || this.uploaded !== null;
        this.retryForm.disabled = blocked;
        this.submit.hidden = !this.retryForm.hidden;
        this.cancel.textContent = this.uploaded === null ? "Cancel" : "Close";
        this.file.disabled = this.name.disabled = blocked || this.uploaded !== null || full || unavailable;
        this.submit.disabled = blocked || this.uploaded === null && (full || unavailable);
        this.trigger.disabled = !this.allowedKinds.length || busy || this.confirming !== null;
        this.cancel.disabled = busy;
        this.retry.disabled = blocked;
        this.confirmDelete.disabled = this.keep.disabled = busy;
        for (const row of this.rows) {
            row.setDisabled(blocked);
            const retry = row.upload.id === this.failedAdd;
            row.add.textContent = retry ? "Retry adding to map" : "Add to map";
            row.add.setAttribute("aria-label", `${row.add.textContent} for ${row.label}`);
        }
        this.progress.hidden = !working;
        this.dialog.setAttribute("aria-busy", String(working));
        this.submit.textContent = this.uploaded === null ? "Upload and add to map" : busy ? "Add to map" : "Retry adding to map";
    }
}

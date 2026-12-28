/** Device-local annotation persistence with protection against stale tab writes. */
import { readAnnotationLayers, MAX_ANNOTATION_DOCUMENT_BYTES } from "./model.js";

/** Own device persistence for drawings and their optional linked-source save state. */
export class AnnotationStorage {
    /**
     * Set the browser database provider without opening a connection yet.
     * @param {IDBFactory} [indexedDB=globalThis.indexedDB] Browser database factory.
     */
    constructor(indexedDB = globalThis.indexedDB) {
        this.indexedDB = indexedDB;
        this.database = null;
        this.revision = 0;
    }

    /**
     * Open this origin's annotation database and validate its saved document.
     * Save repaired filters and release the previous page's Undo reset copy.
     * Only the active document can supply layers to a new page.
     * @param {(layerId:string)=>void} [onFilterCleared] Receives repaired layer IDs after the document is saved.
     * @return {Promise<import("./model.js").AnnotationLayer[]>} Saved layers, or an empty collection.
     * @throws {Error} If storage is unavailable, drawing data is invalid or startup changes cannot be saved.
     */
    async load(onFilterCleared = () => {}) {
        if (!this.indexedDB) throw new Error("This browser does not support polygon storage.");
        this.database = await new Promise((resolve, reject) => {
            const request = this.indexedDB.open("eolab-annotations", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("documents");
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
            request.onblocked = () => reject(new Error("Close other EOLab tabs to open polygon storage."));
        });
        this.database.onversionchange = () => { this.database.close(); this.database = null; };
        const saved = await new Promise((resolve, reject) => {
            const request = this.database.transaction("documents").objectStore("documents").get("annotations");
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const clearedFilters = [];
        const layers = saved ? readAnnotationLayers(saved.document, id => clearedFilters.push(id)) : [];
        if (saved && (!Number.isSafeInteger(saved.revision) || saved.revision < 0)) throw new Error("Saved layer revision is invalid.");
        this.revision = saved?.revision ?? 0;
        if (clearedFilters.length) {
            await this.save({ version: 1, layers });
            clearedFilters.forEach(onFilterCleared);
        } else if (saved?.resetDrawings) {
            // Releasing an inactive copy leaves the active document unchanged. A tab
            // still offering Undo reset can restore its own drawings at this revision.
            await this.#writeRecord({revision: this.revision, document: saved.document});
        }
        return layers;
    }

    /**
     * Atomically save a completed document unless another tab changed it.
     * @param {import("./model.js").AnnotationDocument} document Versioned committed layers; drafts are excluded.
     * @param {import("./model.js").AnnotationLayer[]} [resetDrawings] Device copies held separately
     * until Undo reset, the next layer addition or a fresh page load.
     * @param {()=>boolean} [isCurrent] Cancel a staged replacement if its source changed while waiting for storage.
     * @return {Promise<void>} Resolves after the transaction commits.
     * @throws {Error} If storage is full, closed, exceeds the document limit or changed in another tab.
     */
    async save(document, resetDrawings = [], isCurrent) {
        const contents = resetDrawings.length ? {...document, layers: [...document.layers, ...resetDrawings]} : document;
        if (new TextEncoder().encode(JSON.stringify(contents)).byteLength > MAX_ANNOTATION_DOCUMENT_BYTES) {
            throw new Error("Saved drawings exceed the 8 MiB storage limit for this browser.");
        }
        if (!this.database) throw new Error("Polygon storage is unavailable.");
        const revision = this.revision + 1;
        await this.#writeRecord({revision, document, ...(resetDrawings.length ? {resetDrawings} : {})}, isCurrent);
        this.revision = revision;
    }

    /** Replace the stored record only if the active drawings still match this tab's revision.
     * @param {{revision:number, document:import("./model.js").AnnotationDocument,
     *   resetDrawings?:import("./model.js").AnnotationLayer[]}} record Active document and optional Undo reset copy.
     * @param {()=>boolean} [isCurrent] Check that a pending replacement still applies just before the write.
     * @return {Promise<void>} Completion after the IndexedDB transaction commits.
     * @throws {Error} If another tab edited the drawings or the transaction fails.
     */
    async #writeRecord(record, isCurrent) {
        await new Promise((resolve, reject) => {
            const transaction = this.database.transaction("documents", "readwrite");
            const store = transaction.objectStore("documents");
            let failure = null;
            const request = store.get("annotations");
            request.onsuccess = () => {
                if ((request.result?.revision ?? 0) !== this.revision) {
                    failure = new Error("Polygons changed in another tab. Your changes have not been saved.");
                    transaction.abort();
                    return;
                }
                if (isCurrent && !isCurrent()) {
                    failure = new Error("The drawing changed before it could be saved. Check the layer and try again.");
                    transaction.abort();
                    return;
                }
                store.put(record, "annotations");
            };
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Polygon save was interrupted."));
            transaction.onerror = () => reject(transaction.error);
        });
    }
}

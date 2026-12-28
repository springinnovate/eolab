/** Synchronize author-owned polygons for shared layers attached to this map. */
import { AnnotationSessionsApi } from "./api.js";
import { AnnotationSessionsView } from "./view.js";

const STORAGE_KEY = "eolab-shared-annotation-layers-v1";

/** @typedef {{localId:string,sessionId:string,contributorId:string|null,revision:number,joinCode?:string,
 *     conflict?:boolean,conflictId?:string,pendingColor?:string,recoveryDeviceRevision?:number}} SharedLayerBookmark
 * Private connection and recovery state for one device drawing.
 */

/** Keep each attached shared layer synchronized without transferring another author's edit rights. */
export class AnnotationSessionsController {
    /** Connect sharing to annotation editing through composition-supplied callbacks.
     * @param {Object} options Dependencies and layer callbacks.
     * @param {Document} options.document Browser document.
     * @param {()=>{id:string,collection:Object,deviceRevision:number}[]} options.getLayers Device-saved contributions. Each completed local save replaces the snapshot objects.
     * @param {()=>Promise<void>} options.saveLocalLayers Finish device saves before creating or joining a shared layer. Reject if polygons could not be loaded or saved.
     * @param {(id:string)=>boolean} options.isLayerOnMap Whether a locally stored layer is currently attached to this map.
     * @param {(name:string,collection:Object,options?:Object)=>Promise<string>} options.createLayer Restore an author's polygons, optionally reusing a device layer.
     * @param {(id:string,collection:Object,isCurrent:()=>boolean,recovery:{id:string,matchesShared:boolean})=>Promise<void>} options.recoverLayer Save or verify a personal copy and reopen this contributor's latest polygons together.
     * @param {(id:string,data:Object)=>void} options.present Display collaborators and sharing status on one layer.
     * @param {(id:string)=>void} options.revealLayer Focus drawing controls.
     * @param {(id:string)=>void} options.removeLayer Remove a retained drawing through the map's Undo lifecycle.
     * @param {(id:string)=>Promise<boolean>} options.restoreLayer Restore a removed drawing if its Undo remains available.
     * @param {(id:string)=>void} [options.drawAfterJoining] Open the polygon editor after a visitor joins.
     * @param {Storage} [options.storage] Binding and revision storage. Resolve browser local storage on use so blocked access can be reported during restoration.
     * @param {AnnotationSessionsApi} [options.api] Same-origin session API.
     * @param {Function} [options.createView] Dialog factory for presentation tests.
     */
    constructor({ document, getLayers, saveLocalLayers, isLayerOnMap, createLayer, recoverLayer, present, revealLayer, removeLayer, restoreLayer, drawAfterJoining = () => {}, storage,
        api = new AnnotationSessionsApi(), createView = (doc, actions) => new AnnotationSessionsView(doc, actions) }) {
        Object.assign(this, { getLayers, saveLocalLayers, isLayerOnMap, createLayer, recoverLayer, present, revealLayer, restoreLayer, drawAfterJoining, storage, api });
        this.libraryRevision = 0;
        this.savedBindings = [];
        this.bindings = new Map(); this.closed = false; this.running = null; this.connecting = false;
        this.view = createView(document, { connect: (...args) => this.connect(...args), rename: (id, name) => this.renameContributor(id, name),
            recover: id => this.recover(id),
            retryList: () => this.showYourLayers(), reveal: revealLayer, remove: removeLayer, addLayer: reference => this.addJoinedLayer(reference) });
    }

    /** Read the browser's sharing bookmarks before startup or restoring a saved drawing.
     * @return {SharedLayerBookmark[]} Valid bookmarks for this browser.
     * @throws {Error} If storage is blocked or the bookmark list cannot be read.
     */
    #readBookmarks() {
        const storage = this.storage ?? globalThis.localStorage;
        const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "[]");
        if (!Array.isArray(saved)) throw new Error("Invalid shared-layer bookmarks.");
        return saved.filter(item => {
            if (!item || !/^[\da-f-]{36}$/i.test(item.sessionId) || typeof item.localId !== "string" || !Number.isSafeInteger(item.revision) || item.revision < 0) return false;
            if (item.conflict !== undefined && typeof item.conflict !== "boolean") return false;
            if (item.conflict && !/^[\da-f-]{36}$/i.test(item.conflictId)) return false;
            if (item.pendingColor !== undefined && !/^#[\da-f]{6}$/i.test(item.pendingColor)) return false;
            return true;
        });
    }

    /** Restore bindings only for layers still on this map, then resume synchronization.
     * @param {Object} [options] Startup policy.
     * @param {boolean} [options.restoreBindings=true] Activate private bookmarks; false waits for explicit saved-map references.
     * @param {boolean} [options.refreshImmediately=true] Fetch updates before returning; composition can defer until map restoration.
     * @return {Promise<void>} Completion of the initial refresh.
     */
    async start({ restoreBindings = true, refreshImmediately = true } = {}) {
        try {
            for (const item of this.#readBookmarks()) {
                this.savedBindings.push(item);
                if (restoreBindings && this.isLayerOnMap(item.localId)) this.bindings.set(item.localId, { ...item, remote: new Map(), retryDelay: 5000 });
            }
        } catch (error) { this.view.message(`Could not restore shared layers: ${error.message}`); }
        if (refreshImmediately) await this.refresh();
    }

    /** Identify stored shared layers without making them part of the current map.
     * @return {string[]} Local layer IDs with saved sharing bookmarks.
     */
    bookmarkedLayerIds() { return this.savedBindings.map(binding => binding.localId); }

    /** Find the contributor's bookmark for the drawing actually loaded on this device.
     * Startup reads bookmarks before drawings. A newer recovery can replace that initial
     * bookmark only when the loaded drawing already includes the recovered document.
     * @param {string} sessionId Shared layer being opened.
     * @param {string|null} contributorId Contributor identified by the server.
     * @return {SharedLayerBookmark|undefined} Matching bookmark, or undefined for a new drawing.
     * @throws {Error} If the matching bookmark cannot be checked in browser storage.
     */
    #bookmarkForDrawing(sessionId, contributorId) {
        const layers = this.getLayers();
        const cached = this.savedBindings.find(item => item.sessionId === sessionId && item.contributorId === contributorId &&
            layers.some(layer => layer.id === item.localId));
        if (!cached) return;
        const latest = this.#readBookmarks().find(item => item.localId === cached.localId &&
            item.sessionId === sessionId && item.contributorId === contributorId);
        const drawing = layers.find(layer => layer.id === cached.localId);
        if (Number.isSafeInteger(latest?.recoveryDeviceRevision) &&
            latest.recoveryDeviceRevision > (cached.recoveryDeviceRevision ?? 0) &&
            latest.recoveryDeviceRevision <= drawing.deviceRevision) return latest;
        return cached;
    }

    /** List this browser's memberships on demand without opening or synchronizing them.
     * The read can be dismissed; only its original dialog opening receives the result.
     * @return {Promise<void>} Completion, with loading, empty or failure status while still current.
     */
    async showYourLayers() {
        if (this.connecting || this.closed) return;
        const revision = ++this.libraryRevision;
        this.view.libraryMessage("Loading your layers…");
        try {
            const memberships = await this.api.request("");
            if (this.closed || this.libraryRevision !== revision) return;
            this.view.showLayers(memberships);
            this.syncLibrary();
            this.view.libraryMessage(memberships.length ? "" : "No shared layers joined in this browser.");
        } catch (error) {
            if (!this.closed && this.libraryRevision === revision) this.view.libraryMessage(`Could not load shared layers. ${error.message}`, true);
        }
    }

    /** Update the visible membership list from retained drawing identities. @return {void} */
    syncLibrary() {
        if (this.libraryRevision === 0) return;
        const retained = new Map();
        for (const {sessionId,localId} of this.bindings.values()) {
            if (this.isLayerOnMap(localId)) retained.set(sessionId, localId);
        }
        this.view.syncMapActions(retained);
    }

    /** Reopen a membership using its invitation and existing contributor credentials.
     * @param {{id:string,joinCode:string}} reference Layer returned by the membership list.
     * @return {Promise<void>} Completion, with failures displayed in the membership list for retry.
     */
    async addJoinedLayer(reference) {
        if (this.connecting || this.closed) return;
        this.libraryRevision++;
        this.connecting = true; this.view.busy(true); this.view.libraryMessage("Adding layer…");
        try {
            await this.openMapReference(reference);
            if (!this.closed) { this.syncLibrary(); this.view.libraryMessage(""); }
        } catch (error) { this.view.libraryMessage(error.message); }
        finally { this.connecting = false; this.view.busy(false); }
    }

    /** Persist layer identities, acknowledged revisions and paused uploads for safe reloads.
     * Adopt another tab's pause for the same contribution before allowing further uploads or recovery.
     * A newer server revision never grants this tab permission to upload against it.
     * Only a recovery of a newer device document supersedes this tab's pause.
     * @param {{localId:string,revision:number}} [recovery] Resume this contribution at its verified revision only if the bookmark write succeeds.
     * @return {void}
     * @throws {Error} If browser storage cannot preserve synchronization state.
     */
    saveBindings(recovery) {
        const storage = this.storage ?? globalThis.localStorage;
        const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "[]");
        const inactive = saved.filter(item => !this.bindings.has(item.localId));
        const savedByLayer = new Map(saved.map(item => [item.localId, item]));
        const deviceRevisions = new Map(this.getLayers().map(layer => [layer.id, layer.deviceRevision]));
        const active = [...this.bindings.values()].map(binding => {
            const { localId, sessionId, contributorId, revision, conflict, conflictId, pendingColor, joinCode } = binding;
            const bookmark = { localId, sessionId, contributorId, revision, conflict, conflictId, pendingColor, joinCode };
            const previous = savedByLayer.get(localId);
            const sameContribution = previous?.sessionId === sessionId && previous.contributorId === contributorId;
            if (sameContribution && Number.isSafeInteger(previous.recoveryDeviceRevision)) {
                bookmark.recoveryDeviceRevision = previous.recoveryDeviceRevision;
            }
            const deviceRevision = deviceRevisions.get(localId);
            const superseded = bookmark.recoveryDeviceRevision > deviceRevision;
            if (recovery?.localId === localId && !superseded) {
                bookmark.revision = recovery.revision;
                bookmark.recoveryDeviceRevision = deviceRevision;
                bookmark.conflict = false;
                delete bookmark.conflictId;
            } else if (sameContribution && (previous.conflict || superseded)) {
                bookmark.revision = previous.revision;
                bookmark.conflict = previous.conflict;
                bookmark.conflictId = previous.conflictId;
                if (previous.conflict) {
                    binding.conflict = true;
                    binding.conflictId = previous.conflictId;
                }
            } else if (sameContribution && previous.revision > revision) {
                bookmark.revision = previous.revision;
            }
            return bookmark;
        });
        const bookmarks = [...inactive, ...active];
        storage.setItem(STORAGE_KEY, JSON.stringify(bookmarks));
        this.savedBindings = bookmarks;
    }

    /** Keep an existing bookmark from reopening a rejected contribution for automatic upload.
     * @param {string} localId Paused drawing whose bookmark may still allow uploads.
     * @return {void}
     * @throws {Error} If browser storage cannot record the pause.
     */
    #saveSharingPause(localId) {
        if (this.savedBindings.some(item => item.localId === localId && !item.conflict)) this.saveBindings();
    }

    /** Export only the invitation for a shared layer, never polygons or private identity.
     * @param {string} localId Local annotation identity.
     * @return {{id:string,joinCode:string}|null} Portable reference, or null for an unshared layer.
     */
    getMapReference(localId) {
        const binding = this.bindings.get(localId);
        if (!binding) return null;
        const joinCode = binding.snapshot?.joinCode ?? binding.joinCode;
        if (!joinCode) throw new Error("Wait for the shared layer to connect before sharing this map.");
        return { id: binding.sessionId, joinCode };
    }

    /** Reuse a removed contribution only while this browser still owns it and Undo is available.
     * @param {{id:string,contributorId:string|null}} snapshot Authorized membership returned by the service.
     * @return {Promise<string|null>} Restored local ID, or null to continue the normal opening flow.
     * @throws {Error} If a pending recovery could not be completed.
     */
    async #restoreRemovedContribution(snapshot) {
        if (!snapshot.contributorId) return null;
        const binding = [...this.bindings.values()].findLast(item =>
            item.sessionId === snapshot.id && item.contributorId === snapshot.contributorId);
        if (!binding || this.isLayerOnMap(binding.localId)) return null;
        return await this.restoreLayer(binding.localId) ? binding.localId : null;
    }

    /** Open a live invitation without joining, reusing only this browser's matching contribution.
     * @param {{id:string,joinCode:string}} reference Validated same-site invitation.
     * @param {()=>boolean} [isCurrent] Whether the requesting map restoration is still active.
     * @return {Promise<string|null>} Local layer identity, or null after supersession.
     * @throws {Error} If the layer is unavailable or local persistence fails.
     */
    async openMapReference(reference, isCurrent = () => true) {
        const path = `/invitations/${reference.id}/${reference.joinCode}`;
        const snapshot = await this.api.request(path);
        if (this.closed || !isCurrent()) return null;
        const existing = [...this.bindings.values()].find(binding => binding.sessionId === reference.id && this.isLayerOnMap(binding.localId));
        if (existing) {
            if (existing.contributorId !== snapshot.contributorId) throw new Error("This browser's contributor changed. Reload the map before editing.");
            return existing.localId;
        }
        const restored = await this.#restoreRemovedContribution(snapshot);
        if (this.closed || !isCurrent()) return null;
        if (restored !== null) { await this.refresh(); return restored; }
        const bookmark = this.#bookmarkForDrawing(reference.id, snapshot.contributorId);
        const own = snapshot.layers.find(layer => layer.contributorId === snapshot.contributorId);
        const data = own ? await this.api.request(`${path}/contributors/${own.contributorId}/layers/${own.layerId}`)
            : { revision: 0, collection: { type: "FeatureCollection", name: snapshot.name, features: [] } };
        if (this.closed || !isCurrent()) return null;
        const localId = await this.createLayer(snapshot.name, data.collection, { localId: bookmark?.localId });
        const binding = { ...bookmark, localId, sessionId: reference.id, joinCode: reference.joinCode,
            contributorId: snapshot.contributorId, revision: bookmark?.revision ?? data.revision,
            snapshot, remote: new Map(), retryDelay: 5000 };
        binding.sent = this.#restoredContributionText(binding, data);
        this.bindings.set(localId, binding); this.saveBindings();
        this.display(binding, "Loading shared layers…");
        await this.refresh();
        return localId;
    }

    /** Permit an existing contributor to draw, or prompt an invited visitor for a name.
     * @param {string} localId Layer the user chose to edit.
     * @return {boolean} Whether editing can begin now.
     */
    requestDrawing(localId) {
        const binding = this.bindings.get(localId);
        if (!binding || binding.contributorId) return true;
        this.view.open("contribute", localId, binding.joinCode);
        return false;
    }

    /** Save local polygons, connect this browser to the layer and refresh a previously opened membership list.
     * If saving existing polygons fails, no server request is made and the error appears in the dialog.
     * @param {"create"|"join"|"contribute"} mode Create, explicit join, or first drawing in an invited layer.
     * @param {string} value Name or code.
     * @param {string} name Contributor display name.
     * @param {string|null} [localId=null] Existing local layer to share.
     * @return {Promise<void>} Completion or an error retained in the dialog.
     */
    async connect(mode, value, name, localId = null) {
        if (this.connecting || this.closed) return;
        this.connecting = true; this.view.busy(true); this.view.message("Connecting…");
        let membershipAccepted = false;
        try {
            await this.saveLocalLayers();
            if (this.closed) return;
            const snapshot = await this.api.request(mode === "create" ? "" : "/join", "POST",
                mode === "create" ? { name: value, contributorName: name } : { joinCode: value, contributorName: name });
            if (this.closed) return;
            membershipAccepted = true;
            const existing = [...this.bindings.values()].find(item => item.sessionId === snapshot.id && this.getLayers().some(layer => layer.id === item.localId));
            if (existing?.contributorId) {
                if (existing.contributorId !== snapshot.contributorId) throw new Error("This device's saved layer belongs to a different contributor. Download it before removing it and joining again.");
                if (!this.isLayerOnMap(existing.localId)) {
                    const saved = this.getLayers().find(layer => layer.id === existing.localId);
                    await this.createLayer(snapshot.name, saved.collection, { localId: existing.localId });
                }
                this.view.connected(); this.revealLayer(existing.localId); await this.refresh(); return;
            }
            if (!existing && mode === "join") {
                const restored = await this.#restoreRemovedContribution(snapshot);
                if (this.closed) return;
                if (restored !== null) { this.view.connected(); this.revealLayer(restored); await this.refresh(); return; }
            }
            const own = snapshot.layers.find(layer => layer.contributorId === snapshot.contributorId);
            const bookmark = this.#bookmarkForDrawing(snapshot.id, snapshot.contributorId);
            const data = own ? await this.api.request(`/${snapshot.id}/contributors/${own.contributorId}/layers/${own.layerId}`)
                : { revision: 0, collection: { type: "FeatureCollection", name: snapshot.name, features: [] } };
            if (this.closed) return;
            if (existing) localId = await this.createLayer(snapshot.name, data.collection, { localId: existing.localId, replacePolygons: true });
            else if (!localId) localId = await this.createLayer(snapshot.name, data.collection, { localId: bookmark?.localId });
            const binding = { ...bookmark, localId, sessionId: snapshot.id, joinCode: snapshot.joinCode, contributorId: snapshot.contributorId,
                revision: bookmark?.revision ?? data.revision, remote: new Map(), snapshot, retryDelay: 5000 };
            binding.sent = this.#restoredContributionText(binding, data);
            this.bindings.set(localId, binding); this.saveBindings();
            this.display(binding, "Sharing…"); this.view.connected(); this.revealLayer(localId);
            await this.refresh();
            if (mode === "contribute") this.drawAfterJoining(localId);
        } catch (error) { this.view.message(error.message); }
        finally {
            this.connecting = false;
            this.view.busy(false);
            if (membershipAccepted && this.libraryRevision > 0) void this.showYourLayers();
        }
    }

    /** Return the local upload text when the restored contribution is already saved.
     * Import assigns fresh device IDs. Compare each ordered polygon's editable content
     * once so an unsent bookmark or a change during restoration still gets uploaded.
     * @param {{localId:string,revision:number,snapshot:{name:string}}} binding Restored contributor and last acknowledged revision.
     * @param {{revision:number,collection:Object}} data This contributor's collection fetched from the server.
     * @return {string|undefined} Exact local text for later comparisons, or undefined to keep the first upload.
     */
    #restoredContributionText(binding, data) {
        if (data.revision === 0 || data.revision !== binding.revision) return undefined;
        const saved = this.getLayers().find(layer => layer.id === binding.localId);
        const features = data.collection.features;
        if (!saved || saved.collection.features.length !== features.length) return undefined;
        const matches = saved.collection.features.every(({ properties, geometry }, index) => {
            const server = features[index];
            return properties.name === server.properties.name && properties.note === server.properties.note &&
                JSON.stringify(geometry.coordinates) === JSON.stringify(server.geometry.coordinates);
        });
        return matches ? JSON.stringify({ ...saved.collection, name: binding.snapshot.name }) : undefined;
    }

    /** Offer to keep both versions without changing the drawing until confirmation.
     * @param {string} localId Conflicted drawing selected in Map layers.
     * @return {void}
     */
    requestRecovery(localId) {
        const binding = this.bindings.get(localId);
        if (!binding?.conflict || !binding.contributorId || this.closed || this.connecting) return;
        this.recoveryTarget = binding;
        this.view.open("recover", localId, binding.snapshot.name);
    }

    /** Resume sharing from the current contributor's server revision without uploading either copy.
     * Keep sharing paused until the device drawings and bookmark are saved. A retry
     * reuses a saved copy only if the drawing still matches the verified contribution
     * after any pending device save finishes.
     * Later edits must match that revision even if another tab saves in the meantime.
     * @param {string} localId Drawing confirmed in the recovery dialog.
     * @return {Promise<void>} Completion with failures shown in the dialog for retry.
     */
    async recover(localId) {
        if (this.closed || this.connecting) return;
        const binding = this.recoveryTarget;
        /** @return {boolean} Whether the selected attachment is still on this map. */
        const current = () => !this.closed && this.bindings.get(localId) === binding && this.isLayerOnMap(localId);
        if (!binding?.conflict || !current()) {
            this.view.message("The layer changed. Cancel and check Map layers before trying again.");
            return;
        }
        this.connecting = true;
        binding.recovering = true;
        this.view.busy(true);
        this.view.message("Checking the shared layer…");
        try {
            if (this.running) await this.running;
            const saved = this.getLayers().find(layer => layer.id === localId);
            /** @return {boolean} Whether the device still has the exact snapshot selected for recovery. */
            const unchanged = () => current() && this.getLayers().includes(saved);
            const { sessionId, contributorId } = binding;
            /** Read the session only while this browser still owns the selected contribution.
             * @return {Promise<Object>} Authorized contributors and revisions.
             * @throws {Error} If access or the selected drawing changes, or the read fails.
             */
            const readMembership = async () => {
                const snapshot = await this.api.request(`/${sessionId}`);
                if (!unchanged() || snapshot.id !== sessionId || snapshot.contributorId !== contributorId) {
                    throw new Error("The drawing or your access changed. Cancel and check the layer before trying again.");
                }
                return snapshot;
            };
            await readMembership();
            const data = await this.api.request(`/${sessionId}/contributors/${contributorId}/layers/${sessionId}`);
            const snapshot = await readMembership();
            const own = snapshot.layers.find(layer => layer.contributorId === contributorId && layer.layerId === sessionId);
            if (own?.revision !== data.revision) throw new Error("The shared polygons changed again. Try again to open the latest version.");
            // Retry a failed pause write before changing either drawing on the device.
            this.#saveSharingPause(localId);
            // Equal polygons alone cannot prove that the personal copy was saved.
            const recovery = {localId, revision: data.revision, snapshot};
            await this.recoverLayer(localId, data.collection, unchanged, {
                id: `${binding.conflictId}-${data.revision}`,
                matchesShared: this.#restoredContributionText(recovery, data) !== undefined,
            });
            if (!current()) return;
            binding.pending = null;
            const sent = JSON.stringify({...this.getLayers().find(layer => layer.id === localId).collection, name: snapshot.name});
            try { this.saveBindings(recovery); }
            catch {
                this.view.message("Both versions are saved on this device. Allow browser storage and try again to resume sharing.");
                return;
            }
            Object.assign(binding, recovery, {sent, conflict: false});
            delete binding.conflictId;
            binding.nextAttempt = 0;
            binding.retryDelay = 5000;
            this.recoveryTarget = null;
            this.display(binding, "Personal copy saved in Drawing layers. Sharing resumed.", false, true);
            this.view.connected();
            this.revealLayer(localId);
        } catch (error) {
            if (!this.closed) this.view.message(error.message);
        } finally {
            binding.recovering = false;
            this.connecting = false;
            this.view.busy(false);
        }
    }

    /** Open your current name for editing in one shared layer.
     * @param {string} localId Local layer whose contributor name should change.
     * @return {void}
     */
    editContributorName(localId) {
        const binding = this.bindings.get(localId);
        const own = binding?.snapshot?.contributors.find(person => person.id === binding.contributorId);
        if (!own || this.closed || this.connecting) return;
        this.view.open("rename", localId, own.name);
    }

    /** Save your display name without changing membership or polygon ownership.
     * Server validation errors leave the entered name in the dialog for correction.
     * @param {string} localId Local layer bound to the session being updated.
     * @param {string} name New contributor name; the server validates uniqueness and length.
     * @return {Promise<void>} Completion, with errors displayed in the dialog.
     */
    async renameContributor(localId, name) {
        if (this.connecting || this.closed) return;
        const binding = this.bindings.get(localId);
        if (!binding?.contributorId) return;
        this.connecting = true; this.view.busy(true); this.view.message("Saving name…");
        try {
            const saved = await this.api.request(`/${binding.sessionId}/profile`, "PATCH", { name });
            // Finish any older snapshot before requesting the newly saved name.
            if (this.running) await this.running;
            if (this.closed || this.bindings.get(localId) !== binding) return;
            const own = binding.snapshot?.contributors.find(person => person.id === binding.contributorId);
            if (own) own.name = saved.name;
            binding.nextAttempt = 0;
            this.display(binding, "Name saved");
            await this.refresh();
            if (!this.closed) this.view.connected();
        } catch (error) { this.view.message(error.message); }
        finally { this.connecting = false; this.view.busy(false); }
    }

    /** Copy a bound layer's code, or offer to share an existing local layer.
     * @param {string} localId Local layer identity. @return {Promise<void>}
     */
    async shareLayer(localId) {
        const binding = this.bindings.get(localId);
        if (!binding) {
            this.view.open("create", localId, this.getLayers().find(layer => layer.id === localId)?.collection.name ?? ""); return;
        }
        if (!binding.snapshot) { void this.refresh(); return; }
        try { await navigator.clipboard.writeText(binding.snapshot.joinCode); this.display(binding, "Join code copied"); }
        catch { this.display(binding, `Join code: ${binding.snapshot.joinCode}`); }
    }

    /** Show contributors and save progress without hiding a blocked polygon upload.
     * The public sessionId identifies the same shared layer across browsers for exports.
     * @param {{localId:string,sessionId:string,contributorId:string|null,conflict?:boolean,pendingColor?:string,nextAttempt?:number,
     *     remote:Map<string,{collection:Object}>,snapshot?:{name:string,joinCode:string,contributorId:string|null,
     *     contributors:Array<{id:string,name:string,color:string}>,layers:Array<{contributorId:string,polygonCount:number}>}}} binding Current session for this drawing.
     * @param {string} actionStatus Outcome of the current action, or empty for the polygon conflict alone.
     * @param {boolean} [actionError=false] Whether the current action needs attention.
     * @param {boolean} [confirmed=false] Whether the server acknowledged the latest saved polygons.
     * @return {void}
     */
    display(binding, actionStatus, actionError = false, confirmed = false) {
        const snapshot = binding.snapshot;
        const conflict = "Another tab changed this layer. Your edits stay on this device only. Choose Resume sharing or Download.";
        const status = binding.conflict ? [conflict, actionStatus].filter(Boolean).join(" ") : actionStatus;
        const error = actionError || !!binding.conflict;
        this.present(binding.localId, { sessionId: binding.sessionId, name: snapshot?.name, contributors: snapshot?.contributors.map(person => ({
            ...person, own: person.id === snapshot.contributorId,
            color: person.id === snapshot.contributorId ? binding.pendingColor ?? person.color : person.color,
            polygonCount: snapshot.layers.filter(layer => layer.contributorId === person.id).reduce((sum, layer) => sum + layer.polygonCount, 0),
        })) ?? [],
        colorStatus: binding.pendingColor ? (binding.nextAttempt ? "retrying" : "pending") : null,
        canRecover: !!binding.conflict && !!binding.contributorId,
        collections: [...binding.remote.values()].map(item => item.collection),
        status, error, confirmed, canContribute: !!binding.contributorId, code: snapshot?.joinCode ?? "", exportUrl: binding.contributorId ? `/api/annotation-sessions/${binding.sessionId}/export` : null });
    }

    /** Save your color choice for one layer and retry failed transfers with its usual refresh.
     * Rapid changes replace the pending choice; an older reply cannot replace a newer choice.
     * @param {string} localId Local layer bound to a shared session.
     * @param {string} color Six-digit hexadecimal fill color from the color picker.
     * @return {Promise<void>} Completion of the current synchronization cycle.
     */
    async setContributorColor(localId, color) {
        const binding = this.bindings.get(localId);
        if (!binding?.contributorId || this.closed) return;
        try {
            if (!/^#[\da-f]{6}$/i.test(color)) throw new Error("Choose a valid polygon color.");
            binding.pendingColor = color;
            this.saveBindings();
            binding.nextAttempt = 0;
            this.display(binding, "Saving color…");
            await this.refresh();
        } catch (error) { this.display(binding, error.message, true); }
    }

    /** Debounce committed device changes; drawings are sent only after local saving succeeds.
     * @return {void}
     */
    committedLayersChanged() {
        if (this.closed) return;
        clearTimeout(this.timer); this.timer = setTimeout(() => void this.refresh(), 350);
    }

    /** Refresh all attached shared layers; serialize cycles and retry transient errors.
     * @return {Promise<void>} Completion of the current refresh cycle.
     */
    async refresh() {
        if (this.closed) return;
        if (this.running) { this.again = true; return this.running; }
        clearTimeout(this.timer);
        this.running = this.refreshLayers();
        try { await this.running; }
        finally {
            this.running = null;
            if (!this.closed) { this.timer = setTimeout(() => void this.refresh(), this.again ? 350 : 5000); this.again = false; }
        }
    }

    /** Transfer changed contributions and save only this contributor's own collection.
     * Revision conflicts preserve device data and stop automatic writes for that layer.
     * @return {Promise<void>} Completion with per-layer status, including failures.
     */
    async refreshLayers() {
        const local = new Map(this.getLayers().filter(layer => this.isLayerOnMap(layer.id)).map(layer => [layer.id, layer]));
        for (const [id, binding] of this.bindings) {
            if (!local.has(id) || binding.recovering || binding.nextAttempt > Date.now()) continue;
            let uploadingPolygons = false;
            try {
                const readPath = binding.contributorId ? `/${binding.sessionId}` : `/invitations/${binding.sessionId}/${binding.joinCode}`;
                const snapshot = await this.api.request(readPath);
                if (this.closed || this.bindings.get(id) !== binding || !this.isLayerOnMap(id)) continue;
                if (snapshot.contributorId !== binding.contributorId) throw new Error("This layer belongs to a different contributor. Your local polygons have not been shared.");
                binding.snapshot = snapshot;
                binding.joinCode = snapshot.joinCode;
                if (binding.pendingColor) {
                    const color = binding.pendingColor;
                    const saved = await this.api.request(`/${snapshot.id}/color`, "PATCH", { color });
                    if (this.closed || !this.isLayerOnMap(id)) continue;
                    snapshot.contributors.find(person => person.id === snapshot.contributorId).color = saved.color;
                    if (binding.pendingColor === color) delete binding.pendingColor;
                    else this.again = true;
                    this.saveBindings();
                }
                const keys = new Set();
                for (const layer of snapshot.layers) {
                    if (layer.contributorId === snapshot.contributorId) continue;
                    const key = `${layer.contributorId}/${layer.layerId}`; keys.add(key);
                    const author = snapshot.contributors.find(person => person.id === layer.contributorId);
                    const cached = binding.remote.get(key);
                    if (cached?.revision === layer.revision && cached.authorName === author?.name) continue;
                    const data = cached?.revision === layer.revision ? cached
                        : await this.api.request(`${readPath}/contributors/${layer.contributorId}/layers/${layer.layerId}`);
                    binding.remote.set(key, { revision: data.revision, authorName: author?.name, collection: { ...data.collection,
                        features: data.collection.features.map((feature, index) => ({ ...feature, id: `${layer.contributorId}-${index}`,
                            properties: { ...feature.properties, contributor: author?.name ?? "Contributor", contributorId: layer.contributorId } })) } });
                }
                for (const key of binding.remote.keys()) if (!keys.has(key)) binding.remote.delete(key);
                if (this.bindings.get(id) !== binding || !this.isLayerOnMap(id)) continue;
                if (!binding.contributorId) {
                    binding.retryDelay = 5000; binding.nextAttempt = 0;
                    this.display(binding, "Choose Edit geometry to join this layer and draw.");
                    continue;
                }
                const saved = this.getLayers().find(layer => layer.id === id);
                if (!saved || this.closed) continue;
                const collection = { ...saved.collection, name: snapshot.name };
                const text = JSON.stringify(collection);
                if (!binding.conflict && text !== binding.sent) {
                    this.display(binding, "Saving…");
                    // Retry the identical upload after a lost reply before sending newer edits.
                    binding.pending ??= { revision: binding.revision, collection: structuredClone(collection), text };
                    const pending = binding.pending;
                    uploadingPolygons = true;
                    const response = await this.api.request(`/${snapshot.id}/layers/${snapshot.id}`, "PUT", { revision: pending.revision, collection: pending.collection });
                    uploadingPolygons = false;
                    binding.revision = response.revision; binding.sent = pending.text; this.saveBindings();
                    binding.pending = null;
                    if (text !== binding.sent) this.again = true;
                }
                binding.retryDelay = 5000; binding.nextAttempt = 0;
                const own = snapshot.layers.find(layer => layer.contributorId === snapshot.contributorId);
                if (own) own.polygonCount = collection.features.length;
                else snapshot.layers.push({ contributorId: snapshot.contributorId, polygonCount: collection.features.length });
                const confirmed = !binding.conflict && binding.sent === text && this.getLayers().find(layer => layer.id === id) === saved;
                this.display(binding, binding.conflict ? "" : confirmed ? "Saved" : "Saving…", false, confirmed);
            } catch (error) {
                if (this.closed) return;
                const revisionConflict = uploadingPolygons && error.status === 409;
                let status = error.message;
                if (revisionConflict) {
                    binding.conflict = true;
                    // A color save may have picked up another tab's pause while the upload was pending.
                    binding.conflictId ??= globalThis.crypto.randomUUID();
                    status = "";
                    try { this.#saveSharingPause(id); }
                    catch (storageError) { status = storageError.message; }
                }
                binding.nextAttempt = Date.now() + binding.retryDelay;
                binding.retryDelay = Math.min(binding.retryDelay * 2, 30000);
                this.display(binding, status, true);
            }
        }
    }

    /** Stop refreshes when the application closes. @return {void} */
    destroy() { this.closed = true; clearTimeout(this.timer); }
}

/** Capture fixed rasters, reopen them in the owning browser and release removed copies. */
import {DEFAULT_RASTER_PALETTE_NAME, DEFAULT_RASTER_STYLE} from "./style.js";
import {rasterSourceKey} from "../raster-source.js";

/** Describe the saved selection, even if the Timeline or heat map has since changed.
 * @param {Object} metadata Recorded observation, range or heat map from the saved raster.
 * @return {Array<{label:string,value:string}>} Settings in display order, independent of the source dataset count.
 */
export function describePinnedSettings(metadata) {
    if (metadata.kind === "heat") {
        return [
            {label: "Minimum matches", value: `${metadata.minimum} of ${metadata.rules.length}`},
            ...metadata.rules.map(({label, atMost, cutoff}) => ({
                label: "Cutoff", value: `${label} ${atMost ? "≤" : "≥"} ${cutoff}`,
            })),
        ];
    }
    const rows = metadata.kind === "summary" ? [
        {label: "Variable", value: metadata.source.variable.replaceAll("_", " ")},
        {label: "Statistic and dates", value: metadata.detail},
    ] : [{label: "Observation", value: metadata.detail}];
    if (metadata.unit) rows.push({label: "Unit", value: metadata.unit});
    return rows;
}

/** Capture a numeric grid or reload its server-owned metadata.
 * @param {string|Object} selection Opaque pin ID to open or a new pin request.
 * @return {Promise<Object>} Layer description without paths or session credentials.
 * @throws {Error} When a view expired, was denied or could not be copied.
 */
export async function requestRasterPin(selection) {
    const read = typeof selection === "string";
    const response = await fetch("/api/raster-pins" + (read ? "/" + encodeURIComponent(selection) : ""), {
        method: read ? "GET" : "POST", headers: {"Content-Type": "application/json", "X-EOLab-Processing": "1"},
        body: read ? undefined : JSON.stringify(selection),
    });
    const result = await response.json();
    if (!response.ok) {
        const fallback = read ? "Could not open this layer. Try again." : "Try again.";
        throw new Error(typeof result.detail === "string" ? result.detail : fallback);
    }
    return result;
}

/** Preserve heat colors while keeping the original count as each pixel's value.
 * @param {{style:Object,thresholds:number[]|null,rules:Object[]}} frame Displayed heat legend and vote count.
 * @return {Object} Portable appearance, using ordinary value ranges for large category counts.
 */
export function heatPinAppearance({style, thresholds, rules}) {
    const definition = {...DEFAULT_RASTER_STYLE, midpoint: rules.length / 2, maximum: rules.length};
    if (thresholds) {
        Object.assign(definition, {minimumOpacity: 0, midpointOpacity: 0, maximumOpacity: 0,
            rangeOverrides: thresholds.map((minimum, index) => ({minimum,
                maximum: (thresholds[index + 1] ?? rules.length + 1) - 1,
                color: style.categories[index].color, opacity: 1}))});
    }
    return {kind: "raster", appearanceVersion: 1, mode: thresholds ? "continuous" : "categorical",
        continuous: {definition, paletteName: DEFAULT_RASTER_PALETTE_NAME, styleWasEdited: true},
        categorical: thresholds ? null : style};
}

/** Own the small capture buttons and associate pin metadata with retained map cards. */
export class RasterPins {
    /** A map replacement ends all saves requested on the previous map. */
    #pendingSaves = new AbortController();

    /** Connect private raster saves to Map layers for the current map.
     * @param {Object} options Map controls and layer lifecycle callbacks.
     * @param {Document} [options.doc] Application document. Omit for restoration alone.
     * @param {()=>boolean} [options.canSave] Required with doc. Check current access to Map layers on each update.
     * @param {(raster:Object,lifecycle:Object,presentation:Object)=>Promise<Object|null>} options.display Attach a raster or stage it for a saved map.
     * @param {(key:string)=>Object|null} options.record Look up a retained layer by its map key.
     * @param {(key:string)=>void} [options.reveal] Locate the saved Timeline layer without changing visibility.
     * @param {(message:string,failed?:boolean)=>void} options.notify Report a completed save or failure.
     * @param {()=>void} options.changed Refresh the available copies after adding or removing a layer.
     */
    constructor({doc, display, record, reveal, notify, changed, canSave}) {
        this.display = display;
        this.record = record;
        this.notify = notify;
        this.changed = changed;
        this.layers = new Map();
        this.buttons = new Map();
        if (!doc) return;
        this.canSave = canSave;
        this.preparing = doc.querySelector("#preparing-pins");
        for (const kind of ["observation", "summary", "heat"]) {
            const button = doc.querySelector("#pin-" + kind);
            const label = button.querySelector("span");
            const help = doc.querySelector(kind === "heat" ? "#heat-save-help" : "#timeline-save-help");
            this.buttons.set(kind, {button, help, label, caption: label.textContent, current: null, pending: new Set()});
            button.addEventListener("click", () => this.capture(kind));
        }
        doc.querySelector("#reveal-timeline-layer").addEventListener("click", () => {
            const key = this.buttons.get("summary").savedKey ?? this.buttons.get("observation").savedKey;
            if (key) reveal?.(key);
        });
    }

    /** Offer the displayed date or heat map, or a valid summary as soon as it is requested.
     * Match pending and saved timeline copies to the selected observation or calculation.
     * @param {"observation"|"summary"|"heat"} kind Result offered by the Timeline or Heat map.
     * @param {{name:string,detail:string,key?:string,source?:Object,sources?:Object[],minimum?:number,
     * rules?:Object[],style?:Object,legend?:Object,thresholds?:number[]|null,
     * requestId?:string,withSource?:(copy:(source:Object)=>Promise<Object>)=>Promise<Object>}|null} selection
     * A summary identifies its calculation by requestId and keeps the file available while withSource runs the copy.
     * @return {void}
     */
    offer(kind, selection) {
        const state = this.buttons.get(kind);
        if (!state) return;
        state.current = selection;
        const available = this.canSave();
        state.help.hidden = !available;
        // Keep the date button in place while the next frame loads so Play does not move.
        state.button.hidden = !available || (!selection && kind === "summary");
        const id = selection && JSON.stringify([kind, selection.requestId ?? selection.source ?? selection.sources, selection.minimum]);
        state.identity = id;
        const busy = kind === "heat" ? state.pending.size > 0 : state.pending.has(id);
        const pinned = id && !busy && [...this.layers].find(([, pin]) => pin.identity === id);
        state.savedKey = pinned?.[0];
        state.button.disabled = !available || !selection || busy || Boolean(pinned);
        state.button.setAttribute("aria-busy", String(busy));
        state.button.dataset.done = String(Boolean(pinned));
        state.label.textContent = busy ? "Saving…" : pinned ? "Saved" : state.caption;
    }

    /** Identify the new layer while Save is adding the displayed heat map to the stack.
     * @return {string|null} View key during insertion, or null for ordinary map changes and restores.
     */
    get savingHeatMapKey() {
        const pending = this.buttons.get("heat")?.pending;
        if (pending?.size) {
            for (const [key, pin] of this.layers) if (pending.has(pin.identity)) return key;
        }
        return null;
    }

    /** Clear pending save controls before replacing the map. A copy already being
     * written must finish so its returned ID can be released without adding a layer.
     * @return {void}
     */
    discardPendingSaves() {
        this.#pendingSaves.abort();
        this.#pendingSaves = new AbortController();
        this.preparing?.replaceChildren();
        for (const [kind, state] of this.buttons) {
            state.pending.clear();
            this.offer(kind, null);
        }
    }

    /** Save the current selection and appearance, releasing a new copy if it cannot be added.
     * @param {"observation"|"summary"|"heat"} kind Observation, summary or heat map.
     * @return {Promise<void>} Resolves after adding the hidden layer or reporting a recoverable error.
     */
    async capture(kind) {
        const state = this.buttons.get(kind);
        if (!state.current || state.button.disabled) return;
        const {current, identity} = state;
        const {signal} = this.#pendingSaves;
        state.pending.add(identity);
        this.offer(kind, current);
        const status = kind === "summary" ? this.preparing.ownerDocument.createElement("div") : null;
        if (status) {
            status.textContent = `Saving… ${current.detail} · ${current.name}`;
            this.preparing.append(status);
        }
        let unattachedPinId = null;
        try {
            const {key, name, detail, style, legend, thresholds, ...inputs} = current;
            const record = key && this.record(key);
            const appearance = kind === "heat" ? heatPinAppearance(current) : record.adapter.exportSavedState(record);
            const opacity = record?.entry.opacity ?? 1;
            const description = {kind, name: name.slice(0, 512), detail: detail.slice(0, 512)};
            const result = kind === "summary"
                ? await current.withSource(source => {
                    signal.throwIfAborted();
                    return requestRasterPin({...description, source});
                })
                : await requestRasterPin({...description, ...inputs});
            unattachedPinId = result.pinId;
            if (signal.aborted) return;
            const layerKey = await this.add({...result, identity}, {visible: false, opacity, appearance, signal});
            if (layerKey) {
                unattachedPinId = null;
                this.notify("Saved to Map layers. Select the layer in Publish map to share it.");
            }
        } catch (error) {
            if (!signal.aborted && error.name !== "AbortError") {
                const subject = kind === "heat" ? "the heat map" : current.detail;
                this.notify(`Could not save ${subject}. ${error.message}`, true);
            }
        } finally {
            status?.remove();
            if (!signal.aborted) {
                state.pending.delete(identity);
                this.offer(kind, state.current);
            }
            if (unattachedPinId) await this.removePrivateCopy(unattachedPinId);
        }
    }

    /** Delete a private raster once no retained layer or Undo needs it.
     * A request sent while leaving the page can finish after navigation.
     * @param {string} pinId Opaque raster identity released by the map.
     * @return {Promise<void>} Completion after deletion or a visible cleanup warning.
     */
    async removePrivateCopy(pinId) {
        for (const [key, pin] of this.layers) {
            if (pin.pinId === pinId && this.record(key)) return;
        }
        try {
            const response = await fetch("/api/raster-pins/" + encodeURIComponent(pinId), {
                method: "DELETE", headers: {"X-EOLab-Processing": "1"}, keepalive: true,
            });
            if (response.ok || response.status === 404) return;
        } catch {
            // The fixed expiry still applies if the server could not be reached.
        }
        this.notify("The private copy could not be deleted. It will expire within a year.", true);
    }

    /** Display a fixed raster and keep every heat cutoff available beyond the short layer name.
     * @param {Object} pin Authorized metadata and private or published identity.
     * @param {Object} presentation Initial name, visibility, opacity, appearance and restoration guard.
     * @return {Promise<string|null>} Map card key, or null when superseded.
     * @throws {Error} When publication or display fails.
     */
    async add(pin, presentation) {
        const record = await this.#display(pin, presentation);
        return record?.entry.key ?? null;
    }

    /** Prepare a saved raster with its source identity, appearance and layer lifetime.
     * @param {Object} pin Authorized metadata and private or published identity.
     * @param {Object} presentation Layer settings, including stage for a detached restore.
     * @param {(name:string)=>void} [onName] Report the authorized layer label before rendering starts.
     * @return {Promise<Object|null>} Attached record, detached layer for a batch, or null after cancellation.
     * @throws {Error} If the raster cannot be published or displayed.
     */
    async #display(pin, presentation, onName) {
        const {metadata} = pin;
        const {name, detail} = metadata;
        if (metadata.rules?.length > 1) {
            pin.cutoffDetails = metadata.rules.map(({label, atMost, cutoff}) =>
                `${label} ${atMost ? "≤" : "≥"} ${cutoff}`).join(" · ");
        }
        const label = (metadata.kind === "heat" ? [name, detail] : [detail, name]).join(" · ").slice(0, 512);
        onName?.(label);
        const raster = {label, bbox: metadata.grid.bounds,
            analysisItems: (metadata.datasets ?? []).map(([collection, id]) => ({collection, id})),
            /** @return {{kind:"pinnedRaster",pinId:string}} Current copy after any explicit publication. */
            get source() { return {kind: "pinnedRaster", pinId: pin.pinId}; },
            /** @return {"sharedPin"|"privatePin"} Origin to display for the current copy. */
            get sourceOrigin() { return pin.shared ? "sharedPin" : "privatePin"; },
            /** @return {string} Layer type and privacy label for the current copy. */
            get typeLabel() { return pin.shared ? "Raster" : "Saved · Private"; },
            assets: {data: {"raster:bands": [{unit: metadata.unit ?? metadata.grid.unit}]}},
            capabilities: {pixels: true, statistics: true, calculations: true, modelInput: true}};
        const key = presentation.key ?? rasterSourceKey(raster);
        if (!presentation.stage) this.layers.set(key, pin);
        try {
            const record = await this.display(raster, {
                added: () => {
                    this.layers.set(key, pin);
                    this.changed();
                },
                copy: appearance => ({kind: "pinned-raster", pin, appearance}),
                removed: () => {
                    if (!this.layers.delete(key)) return;
                    for (const [kind, state] of this.buttons) this.offer(kind, state.current);
                    this.changed();
                },
            }, {sourceName: label, ...presentation, key});
            if (!record) this.layers.delete(key);
            if (!presentation.stage) this.changed();
            return record;
        } catch (error) {
            this.layers.delete(key);
            throw error;
        }
    }

    /** Stage a saved raster for ordered attachment once its map has restored the viewport.
     * @param {Object} layer Private or published raster reference and saved appearance.
     * @param {()=>boolean} isCurrent Whether restoration is still wanted.
     * @param {(name:string)=>void} [onName] Show the saved name while the raster is being prepared.
     * @return {Promise<Object|null>} Detached layer or null if superseded.
     * @throws {Error} If access or layer preparation fails.
     */
    async restore(layer, isCurrent, onName) {
        const pin = await requestRasterPin(layer.pinId);
        if (!isCurrent()) return null;
        return this.#display(pin, {stage: true, key: "local:view:" + crypto.randomUUID(), visible: layer.visible, opacity: layer.opacity,
            isCurrent, appearance: layer.style, customName: layer.customName, isCustom: layer.isCustom}, onName);
    }
}

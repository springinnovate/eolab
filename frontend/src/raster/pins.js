/** Private map pins are ordinary raster layers with a session lifetime until publication. */
import {DEFAULT_RASTER_PALETTE_NAME, DEFAULT_RASTER_STYLE} from "./style.js";
import {rasterSourceKey} from "../raster-source.js";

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
    if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Could not pin this view. Try again.");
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
    /** Bind authoring controls to the ordinary map layer lifecycle.
     * @param {{doc:Document,authoring:boolean,display:Function,record:Function,notify:Function,changed:Function}} options
     * Authoring document, raster display and lookup, status and layer-change callbacks.
     */
    constructor({doc, display, record, notify, changed, authoring}) {
        this.display = display;
        this.record = record;
        this.notify = notify;
        this.changed = changed;
        this.layers = new Map();
        this.buttons = new Map();
        if (!authoring) return;
        for (const kind of ["observation", "summary", "heat"]) {
            const button = doc.querySelector("#pin-" + kind);
            const label = button.querySelector("span");
            this.buttons.set(kind, {button, label, caption: label.textContent, current: null, busy: false});
            button.addEventListener("click", () => this.capture(kind));
        }
        doc.querySelector("#heat-pin-footer").hidden = false;
    }

    /** Enable capture only for the current, fully displayed view.
     * @param {string} kind Authoring tool.
     * @param {Object|null} selection Current tool selection or null while changing.
     * @return {void}
     */
    offer(kind, selection) {
        const state = this.buttons.get(kind);
        if (!state) return;
        state.current = selection;
        state.button.hidden = !selection && kind !== "heat";
        const id = selection && JSON.stringify([kind, selection.source ?? selection.sources, selection.minimum]);
        state.identity = id;
        const pinned = id && [...this.layers.values()].some(pin => pin.identity === id);
        state.button.disabled = !selection || state.busy || Boolean(pinned);
        state.button.dataset.done = String(Boolean(pinned));
        state.label.textContent = state.busy ? "Pinning…" : pinned ? "Pinned" : state.caption;
    }

    /** Freeze selection and appearance before awaiting network or storage work.
     * @param {string} kind Observation, summary or heat map.
     * @return {Promise<void>} Resolves after adding the hidden layer or reporting a recoverable error.
     */
    async capture(kind) {
        const state = this.buttons.get(kind);
        if (!state.current || state.button.disabled) return;
        const {current, identity} = state;
        state.busy = true;
        this.offer(kind, current);
        try {
            const {key, name, detail, style, legend, thresholds, ...source} = current;
            const record = key && this.record(key);
            const appearance = kind === "heat" ? heatPinAppearance(current) : record.adapter.exportSavedState(record);
            const opacity = record?.entry.opacity ?? 1;
            const result = await requestRasterPin({kind, name: name.slice(0, 512), detail: detail.slice(0, 512), ...source});
            await this.add({...result, identity}, {visible: false, opacity, appearance});
            this.notify("Pinned in Map layers for this session. Choose it in Publish map to share it.");
        } catch (error) {
            this.notify(error.message);
        } finally {
            state.busy = false;
            this.offer(kind, state.current);
        }
    }

    /** Display a fixed raster through the same adapter as other single-band layers.
     * @param {Object} pin Authorized metadata and session or shared identity.
     * @param {Object} presentation Initial name, visibility, opacity, appearance and restoration guard.
     * @return {Promise<string|null>} Map card key, or null when superseded.
     * @throws {Error} When publication or display fails.
     */
    async add(pin, presentation) {
        const {metadata, pinId} = pin;
        const source = {kind: "pinnedRaster", pinId};
        const key = presentation.key ?? rasterSourceKey(source);
        const {name, detail} = metadata;
        const label = (metadata.kind === "heat" ? [name, detail] : [detail, name]).join(" · ").slice(0, 512);
        const raster = {source, label, bbox: metadata.grid.bounds, pin,
            assets: {data: {"raster:bands": [{unit: metadata.unit ?? metadata.grid.unit}]}},
            capabilities: {pixels: true, statistics: true, calculations: false, modelInput: false}};
        this.layers.set(key, pin);
        try {
            const record = await this.display(raster, {
                copy: appearance => ({kind: "pinned-raster", pin, appearance}),
                removed: () => {
                    this.layers.delete(key);
                    for (const [kind, state] of this.buttons) this.offer(kind, state.current);
                    this.changed();
                },
            }, {sourceName: label, ...presentation, key});
            if (!record) this.layers.delete(key);
            this.changed();
            return record?.entry.key ?? null;
        } catch (error) {
            this.layers.delete(key);
            throw error;
        }
    }

    /** Open a saved layer independently of any editable timeline or calculator.
     * @param {Object} layer Published pin reference and saved appearance.
     * @param {()=>boolean} isCurrent Whether restoration is still wanted.
     * @return {Promise<string|null>} Added layer key or null if superseded.
     * @throws {Error} If this map no longer has access.
     */
    async restore(layer, isCurrent) {
        const pin = await requestRasterPin(layer.pinId);
        if (!isCurrent()) return null;
        return this.add(pin, {key: "local:view:" + crypto.randomUUID(), visible: layer.visible, opacity: layer.opacity,
            isCurrent, appearance: layer.style, customName: layer.customName, isCustom: layer.isCustom});
    }
}

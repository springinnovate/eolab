/** Present a copied style as a brush until the user leaves the layer list or presses Escape. */
import { createLayerActionIcon } from "./action-icon.js";

/** @typedef {import("./layer-stack-view.js").MapLayerStackSnapshot} Layer */
/** @typedef {{text:string, title?:string, allowed?:boolean}} BrushHint */

const EXIT_HINT = "Click outside the layer list or press Esc to exit paste style.";

/** Draw the panel's outline brush using the fixed symbol or a middle color from its palette.
 * @param {Layer["legend"]} legend Source appearance at copy time.
 * @return {string} CSS image with a transparent background and the paint tip at (2, 22).
 */
function brushImage(legend) {
    const ramp = legend?.gradient?.match(/#[\da-f]{6}/gi);
    const entries = legend?.entries;
    const symbol = legend?.symbol ?? entries?.[Math.floor(entries.length / 2)]?.symbol;
    const color = ramp?.[Math.floor(ramp.length / 2)] ??
        (symbol?.fillOpacity ? symbol.fill : null) ?? symbol?.stroke ?? "#4a4a4a";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"
        stroke="#4a4a4a" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <path fill="#fff" d="M5 12 8 9a2.4 2.4 0 0 1 3.4 0l.6.6 6.4-6.8a2 2 0 1 1 2.8 2.8L14.4 12l.6.6a2.4 2.4 0 0 1 0 3.4l-3 3Z"/>
        <path fill="${color}" d="m5 12 7 7-1 1c-2 2-4.5 2-9 2 1.9-3 .1-7 3-10Z"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** Explain the adapter's decision, naming both layers for a raster/vector mismatch.
 * @param {Layer} layer Target in its current state.
 * @param {Pick<Layer, "key"|"label"|"datasetKind">} source Layer at copy time.
 * @return {BrushHint} Feedback for the pointer, keyboard and assistive technology.
 */
function describeTarget(layer, source) {
    const {canPaste, pasted, pasteReason, pasting} = layer.styleClipboard;
    if (layer.key === source.key) return {text: `You copied the style from ${source.label}. Choose another layer.`};
    if (pasted) return {text: `Style already pasted to ${layer.label}. Choose another layer.`};
    if (layer.styleEditingEnabled === false) return {text: "Style editing is unavailable."};
    if (canPaste) return {text: "Paste style to this layer", allowed: true};
    if (pasting) return {text: pasteReason};
    const kinds = ["raster", "vector"];
    if (source.datasetKind !== layer.datasetKind && kinds.includes(layer.datasetKind) && kinds.includes(source.datasetKind)) {
        return {
            title: `${layer.label} needs a ${layer.datasetKind} style.`,
            text: `You copied a ${source.datasetKind} style from ${source.label}.`,
        };
    }
    return {text: pasteReason};
}

/** Own the temporary row targets, cursor and pointer or keyboard feedback for one copy. */
export class LayerStyleBrush {
    /** Activate the brush without changing the map or taking over scrolling.
     * @param {Document} doc Workspace document.
     * @param {HTMLElement} list Layer list whose rows accept the copied style.
     * @param {Layer} source Snapshot when Copy style succeeded.
     * @param {PointerEvent} event Click or keyboard activation that started the brush.
     * @param {()=>void} exit Restore ordinary row controls and clear the copied style.
     */
    constructor(doc, list, source, event, exit) {
        this.doc = doc;
        this.source = {key: source.key, label: source.label, datasetKind: source.datasetKind};
        this.listeners = new AbortController();
        /** @type {WeakMap<HTMLButtonElement, BrushHint>} */
        this.hints = new WeakMap();
        /** @type {{x:number,y:number}|null} Last pointer position, or null for keyboard navigation. */
        this.point = event.detail ? {x: event.clientX, y: event.clientY} : null;
        this.touch = event.pointerType === "touch";
        const root = doc.body;
        root.style.setProperty("--layer-brush", brushImage(source.legend));
        root.classList.add("is-pasting-style");
        this.tooltip = doc.createElement("div");
        this.tooltip.className = "map-layer-action-tooltip map-layer-brush-tooltip";
        this.tooltip.setAttribute("role", "tooltip");
        this.tooltip.setAttribute("popover", "manual");
        this.title = doc.createElement("strong");
        this.text = doc.createElement("span");
        const message = doc.createElement("div");
        message.append(this.title, this.text);
        this.tooltip.append(createLayerActionIcon(doc, "style-unavailable"), message);
        root.append(this.tooltip);
        this.tooltip.showPopover();

        const options = {capture: true, signal: this.listeners.signal};
        const viewport = doc.defaultView;
        viewport.addEventListener("keydown", e => {
            if (e.key === "Tab") this.point = null;
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopImmediatePropagation();
            exit();
        }, options);
        for (const type of ["pointermove", "pointerdown"]) {
            viewport.addEventListener(type, e => {
                this.touch = e.pointerType === "touch";
                this.point = {x: e.clientX, y: e.clientY};
                this.refresh();
            }, options);
        }
        viewport.addEventListener("pointerdown", e => {
            if (!list.contains(e.target)) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        }, options);
        viewport.addEventListener("click", e => {
            if (this.hints.has(e.target)) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!list.contains(e.target)) exit();
        }, options);
        for (const type of ["scroll", "resize", "focusin"]) {
            viewport.addEventListener(type, () => this.refresh(), options);
        }
    }

    /** Cover the full row with a single keyboard and pointer target while keeping its appearance.
     * @param {Layer} layer Latest owner state.
     * @param {HTMLElement} row Rebuilt layer row.
     * @param {string} name Accessible name distinguishing layers with the same label.
     * @param {()=>void} paste Apply the copied style to this layer.
     * @return {HTMLButtonElement} Focus target for this row, including unavailable layers.
     */
    addTarget(layer, row, name, paste) {
        const hint = describeTarget(layer, this.source);
        for (const child of row.children) child.inert = true;
        const target = this.doc.createElement("button");
        target.type = "button";
        target.dataset.layerKey = layer.key;
        target.dataset.layerAction = "style-target";
        target.setAttribute("aria-label", hint.allowed ? `Paste style to ${name}` : name);
        target.setAttribute("aria-description", [hint.title, hint.text].filter(Boolean).join(" "));
        target.setAttribute("aria-disabled", String(!hint.allowed));
        target.setAttribute("aria-busy", String(layer.styleClipboard.pasting));
        if (hint.allowed) target.addEventListener("click", paste);
        if (layer.key === this.source.key) this.sourceTarget = target;
        this.hints.set(target, hint);
        row.append(target);
        return target;
    }

    /** Keep the tooltip over the current target across scrolling, pointer motion and row replacement.
     * @return {void}
     */
    refresh() {
        const viewport = this.doc.defaultView;
        const target = this.point ? this.doc.elementFromPoint(this.point.x, this.point.y) : this.doc.activeElement;
        const hint = this.hints.get(target);
        if (this.current !== (hint ? target : null)) {
            this.current?.classList.remove("show-brush");
            this.current?.parentElement?.classList.remove("is-brush-target", "is-brush-blocked");
            this.current = hint ? target : null;
            if (hint?.allowed) target.parentElement.classList.add("is-brush-target");
            else if (hint?.title) target.parentElement.classList.add("is-brush-blocked");
            this.title.hidden = !hint?.title;
            this.title.textContent = hint?.title ?? "";
            this.text.textContent = hint?.text ?? EXIT_HINT;
            this.tooltip.classList.toggle("is-incompatible", Boolean(hint?.title));
        }
        const bounds = this.current?.getBoundingClientRect();
        const showBrush = this.touch || !this.point;
        this.current?.classList.toggle("show-brush", showBrush);
        const tall = bounds?.height > 80;
        const x = bounds && showBrush ? bounds.left + bounds.width * (tall ? 0.7 : 0.63) : this.point?.x ?? 6;
        const y = bounds && showBrush ? bounds.top + bounds.height * (tall ? 0.56 : 0.78) : this.point?.y ?? 6;
        const {width, height} = this.tooltip.getBoundingClientRect();
        let left = x + 30;
        const swatch = this.current?.parentElement.querySelector(".map-layer-color-key")?.getBoundingClientRect();
        if (swatch && viewport.innerWidth > 555 && (hint?.title || left + width >= swatch.left)) {
            left = Math.max(left, swatch.right + 8);
        }
        let top = y - height / 2 - 5;
        if (left + width > viewport.innerWidth - 6) {
            left = x - width - 12;
            if (bounds || left < 6) {
                left = x - 18;
                top = (bounds && !tall ? bounds.bottom : y) + 8;
                const source = this.sourceTarget?.getBoundingClientRect();
                if (top + height > viewport.innerHeight - 6 || (bounds?.top < source?.top && top + height > source.top)) {
                    top = Math.min(bounds?.top ?? y, y - 24) - height - 4;
                }
            }
        }
        this.tooltip.style.left = `${Math.max(6, Math.min(left, viewport.innerWidth - width - 6))}px`;
        this.tooltip.style.top = `${Math.max(6, Math.min(top, viewport.innerHeight - height - 6))}px`;
    }

    /** Release all document input and cursor overrides, including when the viewer is destroyed.
     * @return {void}
     */
    destroy() {
        this.listeners.abort();
        this.tooltip.remove();
        this.doc.body.classList.remove("is-pasting-style");
        this.doc.body.style.setProperty("--layer-brush", "");
    }
}

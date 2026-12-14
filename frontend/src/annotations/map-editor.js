/** Leaflet drawing gestures and visible editing-mode instructions. */
import { geoArea } from "d3";
import { MAX_ANNOTATION_NAME_LENGTH, MAX_ANNOTATION_NOTE_LENGTH } from "./model.js";
import { updatePolygonLabel } from "./polygon-label.js";

const EDGE_INSERTION_DISTANCE_PIXELS = 10;
const VERTEX_HANDLE_CLEARANCE_PIXELS = 14;

/** Estimate the smaller spherical area independent of the direction points were drawn.
 * @param {number[][]} vertices Open ring of longitude and latitude pairs.
 * @return {string} Approximate hectares or an empty label before three points.
 */
export function drawingArea(vertices) {
    if (vertices.length < 3) return "";
    const area = geoArea({type: "Polygon", coordinates: [[...vertices, vertices[0]]]});
    const hectares = Math.min(area, 4 * Math.PI - area) * 6371008.8 ** 2 / 10000;
    return `≈ ${hectares.toLocaleString(undefined, {maximumSignificantDigits: 4})} ha`;
}

/** Render one polygon draft and forward editing gestures to its owner. */
export class AnnotationMapEditor {
    /**
     * Attach the editing strip and map listeners without entering editing mode.
     * @param {Object} options Editor dependencies and intent callbacks.
     * @param {Object} options.leaflet Leaflet namespace.
     * @param {Object} options.map Leaflet map.
     * @param {import("./polygon-label-layout.js").PolygonLabelLayout} options.labelLayout Map-local annotation label placement.
     * @param {(point:number[])=>void} options.onAdd Add a longitude/latitude vertex.
     * @param {(index:number,point:number[])=>void} options.onInsert Insert a vertex before the index.
     * @param {(index:number,point:number[])=>void} options.onMove Move a vertex.
     * @param {(index:number)=>void} options.onDelete Remove one vertex.
     * @param {()=>void} options.onSave Close and save a new polygon or save edits.
     * @param {()=>void} options.onCancel Discard a draft or exit after completion.
     * @param {(name:string,note:string)=>void} options.onTextChange Update polygon text.
     * @param {()=>void} options.onCommitText Commit completed polygon text on blur.
     * @param {()=>void} options.onUndoClose Resume the most recent outline.
     * @param {(redo:boolean)=>void} options.onHistory Undo or redo a point.
     * @param {(name:string)=>void} options.onRename Rename this personal drawing.
     */
    constructor({ leaflet, map, labelLayout, onAdd, onInsert, onMove, onDelete, onSave, onCancel, onTextChange,
        onCommitText, onUndoClose, onHistory, onRename }) {
        this.leaflet = leaflet;
        this.map = map;
        this.onInsert = onInsert;
        this.onMove = onMove;
        this.onDelete = onDelete;
        this.onSave = onSave;
        this.onCancel = onCancel;
        this.draft = null;
        this.polygonDrag = null;
        this.edgePreview = null;
        this.suppressClick = false;
        this.vertexMarkers = [];
        this.drawing = leaflet.layerGroup();
        this.labelLayout = labelLayout;
        labelLayout.register(this, () => this.drawing.getLayers().filter(layer => layer.getTooltip?.()), true);
        this.document = map.getContainer().ownerDocument;
        this.strip = this.document.createElement("section");
        this.strip.className = "annotation-editor-strip";
        this.strip.setAttribute("aria-label", "Polygon editor");
        this.strip.hidden = true;
        const header = this.row("annotation-drawing-header");
        this.swatch = this.document.createElement("span");
        this.swatch.className = "annotation-drawing-swatch";
        this.heading = this.document.createElement("strong");
        this.rename = this.iconButton("Rename layer", "M15 4l5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14Z", () => {
            this.layerInput.value = this.layerName;
            this.heading.hidden = this.rename.hidden = true;
            this.layerInput.hidden = false;
            this.layerInput.focus();
            this.layerInput.select();
        });
        this.layerInput = this.document.createElement("input");
        this.layerInput.setAttribute("aria-label", "Layer name");
        this.layerInput.maxLength = MAX_ANNOTATION_NAME_LENGTH;
        this.layerInput.hidden = true;
        this.layerInput.addEventListener("blur", () => {
            this.layerInput.hidden = true;
            this.heading.hidden = false;
            this.rename.hidden = !this.options.personal;
            if (this.draft) onRename(this.layerInput.value);
        });
        this.metrics = this.document.createElement("span");
        this.metrics.className = "annotation-drawing-metric";
        this.history = this.row("annotation-drawing-history");
        this.undo = this.iconButton("Undo last point", "M9 5 3 11l6 6M3 11h12a6 6 0 0 1 6 6v2", () => onHistory(false));
        this.redo = this.iconButton("Redo last point", "m15 5 6 6-6 6m6-6H9a6 6 0 0 0-6 6v2", () => onHistory(true));
        this.history.append(this.undo, this.redo);
        this.status = this.document.createElement("span");
        this.status.className = "annotation-drawing-status";
        this.status.setAttribute("role", "status");
        this.undoClose = this.button("Undo close", onUndoClose);
        header.append(this.swatch, this.heading, this.rename, this.layerInput, this.metrics, this.history, this.status, this.undoClose);
        this.disclosure = this.document.createElement("p");
        this.disclosure.className = "annotation-drawing-disclosure";
        this.instruction = this.document.createElement("p");
        this.instruction.setAttribute("role", "status");
        this.error = this.document.createElement("p");
        this.error.className = "annotation-error";
        this.error.setAttribute("role", "alert");
        this.problem = this.document.createElement("p");
        this.problem.className = "annotation-error";
        this.problem.setAttribute("role", "alert");
        this.fields = this.row("annotation-drawing-fields");
        const nameField = this.document.createElement("label");
        nameField.textContent = "Polygon name";
        this.polygonName = this.document.createElement("input");
        this.polygonName.type = "text";
        this.polygonName.maxLength = MAX_ANNOTATION_NAME_LENGTH;
        nameField.append(this.polygonName);
        this.noteField = this.document.createElement("label");
        this.noteField.textContent = "Notes";
        this.polygonNote = this.document.createElement("textarea");
        this.polygonNote.rows = 2;
        this.polygonNote.maxLength = MAX_ANNOTATION_NOTE_LENGTH;
        this.noteField.append(this.polygonNote);
        this.notes = this.iconButton("Add notes", "M20 15a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Zm-12-5h7m-3.5-3.5v7", () => {
            this.showNotes(this.noteField.hidden);
            if (!this.noteField.hidden) this.polygonNote.focus();
        });
        this.area = this.document.createElement("span");
        this.area.className = "annotation-drawing-metric";
        this.fields.append(nameField, this.notes, this.area);
        for (const field of [this.polygonName, this.polygonNote]) {
            field.addEventListener("input", () => onTextChange(this.polygonName.value, this.polygonNote.value));
            field.addEventListener("blur", () => { if (this.draft?.review) onCommitText(); });
        }
        const actions = this.row("annotation-drawing-actions");
        this.save = this.button("Save changes", onSave);
        this.cancel = this.button("Cancel", onCancel);
        this.help = this.document.createElement("details");
        const summary = this.document.createElement("summary");
        summary.textContent = "Drawing help";
        const text = this.document.createElement("p");
        text.textContent = "Click to add points. Drag a point to reshape the polygon or drag inside to move it. Click an edge to insert a point. Right-click a point to remove it. Drag outside to pan. Use Tab to reach a point, the arrow keys to move it, Insert to add a point and Delete to remove it. Press Enter on the first point to close and save a new polygon. Escape cancels an unfinished outline.";
        this.help.append(summary, text);
        actions.append(this.instruction, this.save, this.cancel);
        this.strip.append(header, this.disclosure, this.fields, this.noteField, this.error, this.problem, actions, this.help);
        this.strip.addEventListener("keydown", event => {
            if (event.key.startsWith("Arrow")) event.stopPropagation();
            if (event.key !== "Enter" || event.isComposing) return;
            if (event.target === this.layerInput || this.draft?.review && event.target === this.polygonName) {
                event.preventDefault();
                event.stopPropagation();
                event.target.blur();
                this.map.getContainer().focus({preventScroll: true});
            } else if (event.ctrlKey || event.metaKey || event.target === this.polygonName) {
                event.preventDefault();
                event.stopPropagation();
                if (this.draft?.review) onCommitText();
                else onSave();
            }
        });
        map.getContainer().append(this.strip);
        leaflet.DomEvent.disableClickPropagation(this.strip);
        leaflet.DomEvent.disableScrollPropagation(this.strip);
        this.click = event => {
            if (!this.draft || this.polygonDrag || this.suppressClick) return;
            const point = [event.latlng.lng, event.latlng.lat];
            if (this.draft.review) { onAdd(point); return; }
            const insertion = this.findEdgeInsertion(this.map.latLngToContainerPoint(event.latlng));
            if (insertion) this.onInsert(insertion.index, insertion.position);
            else if (this.draft.isNew) onAdd(point);
        };
        this.previewEdge = event => this.showEdgePreview(event);
        this.clearPreview = () => this.clearEdgePreview();
        map.getContainer().addEventListener("pointermove", this.previewEdge);
        map.getContainer().addEventListener("pointerleave", this.clearPreview);
        map.on("movestart zoomstart", this.clearPreview);
        this.keydown = event => {
            if (!this.draft || event.isComposing) return;
            if (event.key === "Escape" && event.target === this.layerInput) {
                event.preventDefault();
                event.stopPropagation();
                this.layerInput.value = this.layerName;
                this.layerInput.blur();
                this.rename.focus();
                return;
            }
            if (this.draft.isNew && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" &&
                !event.target.closest?.("input, textarea, [contenteditable]")) {
                event.preventDefault();
                onHistory(event.shiftKey);
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onCancel();
            }
        };
        this.cancelDrag = () => {
            this.clearEdgePreview();
            if (this.polygonDrag) { this.finishPolygonDrag(true); this.render(this.draft); }
        };
        map.on("zoomstart", this.cancelDrag);
        this.document.defaultView.addEventListener("blur", this.cancelDrag);
        map.on("click", this.click);
        this.document.addEventListener("keydown", this.keydown, true);
    }

    /**
     * Create an accessible editing-strip button.
     * @param {string} label Visible action label.
     * @param {()=>void} action Editing intent.
     * @return {HTMLButtonElement} Button.
     */
    button(label, action) {
        const button = this.document.createElement("button");
        button.type = "button";
        button.className = "secondary-button";
        button.textContent = label;
        button.addEventListener("click", action);
        return button;
    }

    /**
     * Move the draft label with the polygon, using the current contributor's display name.
     * The display name never changes the editable draft or its ownership.
     * @param {Object} shape Leaflet polygon whose geometry was updated.
     * @return {void}
     */
    updateDraftLabel(shape) {
        const polygon = { ...this.draft.polygon, contributor: this.contributor ?? this.draft.polygon.contributor };
        updatePolygonLabel(shape, polygon, this.style, this.document, "tooltipPane");
    }

    /** Build a compact strip row.
     * @param {string} className Row role for layout.
     * @return {HTMLDivElement} Empty row.
     */
    row(className) {
        const row = this.document.createElement("div");
        row.className = className;
        return row;
    }

    /** Label a compact command for both keyboard and pointer users.
     * @param {string} label Accessible command.
     * @param {string} path Static 24-unit SVG path.
     * @param {()=>void} action Editor command.
     * @return {HTMLButtonElement} Icon button.
     */
    iconButton(label, path, action) {
        const button = this.button("", action);
        button.className = "annotation-icon-button";
        button.title = label;
        button.setAttribute("aria-label", label);
        const icon = this.document.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("aria-hidden", "true");
        icon.setAttribute("viewBox", "0 0 24 24");
        const stroke = this.document.createElementNS("http://www.w3.org/2000/svg", "path");
        stroke.setAttribute("d", path);
        icon.append(stroke);
        button.append(icon);
        return button;
    }

    /** Show or collapse the optional polygon note.
     * @param {boolean} open Whether the note field should be visible.
     * @return {void}
     */
    showNotes(open) {
        this.noteField.hidden = !open;
        this.notes.title = open ? "Hide notes" : this.polygonNote.value ? "Edit notes" : "Add notes";
        this.notes.setAttribute("aria-label", this.notes.title);
        this.notes.setAttribute("aria-expanded", String(open));
    }

    /** Update persistence feedback without changing the focused field or map geometry.
     * @param {string} status Short save state.
     * @param {string} problem Device or sharing error.
     * @return {void}
     */
    showSaveStatus(status, problem) {
        this.status.textContent = status;
        this.problem.textContent = problem;
    }

    /** Show actions and hints for placing, reviewing or deliberately editing a polygon.
     * @param {import("./model.js").PolygonDraft} draft Current editor state.
     * @param {boolean} changed Whether to reset fields for a new state.
     * @return {void}
     */
    renderStrip(draft, changed) {
        const {isNew, polygon, review = false} = draft;
        const {personal, shared, canRedo} = this.options;
        const n = polygon.vertices.length;
        const action = shared ? "Close and share" : "Close polygon";
        this.heading.textContent = this.layerName;
        this.heading.title = this.layerName;
        this.swatch.style.backgroundColor = this.style.color;
        this.rename.hidden = !personal || !this.layerInput.hidden;
        this.status.hidden = this.undoClose.hidden = !review;
        this.fields.hidden = isNew;
        if (changed) {
            this.showSaveStatus(review ? "Saving…" : "", "");
            this.showNotes(!isNew && !!polygon.note);
            this.help.open = false;
        }
        if (changed || this.document.activeElement !== this.polygonName) this.polygonName.value = polygon.name;
        if (changed || this.document.activeElement !== this.polygonNote) this.polygonNote.value = polygon.note;
        this.history.hidden = !isNew;
        this.undo.disabled = !n;
        this.redo.disabled = !canRedo;
        const area = drawingArea(polygon.vertices);
        this.metrics.hidden = !isNew;
        this.metrics.textContent = n ? `${n} ${n === 1 ? "point" : "points"}${area ? " · " + area : ""}` : "";
        this.area.textContent = area;
        this.disclosure.hidden = !shared;
        this.disclosure.textContent = isNew ? "Closing the polygon shares it with everyone in this layer." :
            review ? "Everyone in this layer can see the name and notes." : "Everyone in this layer can see saved changes.";
        this.save.hidden = review || (isNew && n < 3);
        this.save.textContent = isNew ? action : "Save changes";
        this.cancel.textContent = review ? "Done drawing" : "Cancel";
        const click = this.leaflet.Browser?.mobile ? "Tap" : "Click";
        this.instruction.textContent = review ? `${click} the map to start another polygon.` :
            !isNew ? "Drag points to reshape." : !n ? `${click} the map to start a polygon.` :
                n === 1 ? "Add at least two more points." : n === 2 ? "Add at least one more point." :
                    `${click} the first point to close.`;
    }

    /**
     * Draw editable vertices and a draggable polygon interior; leave outside-map gestures available.
     * @param {import("./model.js").PolygonDraft|null} draft Polygon draft, or null to return to inspection.
     * @param {string} [message=""] Validation error to show beside the controls.
     * @param {import("./model.js").AnnotationStyle|null} [style=this.style] Draft fill color and label appearance; the editing border remains distinct.
     * @param {string} [layerName=this.layerName] Destination layer's display name.
     * @param {string|null} [contributor=this.contributor] Contributor name or null for imported metadata.
     * @param {{shared:boolean,personal:boolean,canRedo:boolean}} [options=this.options] Drawing permissions and point history.
     * @return {void}
     */
    render(draft, message = "", style = this.style, layerName = this.layerName, contributor = this.contributor, options = this.options) {
        this.options = options;
        const changed = draft !== this.draft;
        this.contributor = contributor;
        this.style = style;
        this.layerName = layerName;
        const entering = !this.draft && !!draft;
        const leaving = !!this.draft && !draft;
        if (entering) {
            this.restoreDoubleClickZoom = this.map.doubleClickZoom.enabled();
            this.map.doubleClickZoom.disable();
            this.previousFocus = this.document.activeElement;
        }
        if (leaving && this.restoreDoubleClickZoom) this.map.doubleClickZoom.enable();
        this.finishPolygonDrag(true);
        this.draft = draft;
        this.strip.hidden = !draft;
        this.map.getContainer().classList.toggle("is-editing-annotation", !!draft);
        this.clearEdgePreview();
        this.drawing.clearLayers();
        this.outline = null;
        this.labelLayout.schedule();
        this.vertexMarkers = [];
        this.error.textContent = message;
        if (!draft) {
            this.map.removeLayer(this.drawing);
            if (leaving) {
                const target = this.previousFocus?.isConnected && this.previousFocus.getClientRects().length
                    ? this.previousFocus : this.map.getContainer();
                target.focus({ preventScroll: true });
            }
            return;
        }
        this.renderStrip(draft, changed);
        if (draft.review) {
            if (changed) this.map.getContainer().focus({preventScroll: true});
            return;
        }
        this.drawing.addTo(this.map);
        const vertices = draft.polygon.vertices;
        const latlngs = vertices.map(([lng, lat]) => [lat, lng]);
        if (vertices.length > 0) {
            const draggable = vertices.length >= 3;
            const options = { color: "#087fbe", fillColor: style?.color ?? "#087fbe", weight: 2, smoothFactor: 0, fillOpacity: 0.15, dashArray: draggable && draft.isNew ? "5 4" : null,
                interactive: draggable, bubblingMouseEvents: false, className: "annotation-draft-polygon" };
            const shape = draggable ? this.leaflet.polygon(latlngs, options) : this.leaflet.polyline(latlngs, options);
            shape.addTo(this.drawing);
            this.outline = draggable && draft.isNew ? this.leaflet.polyline(latlngs, {
                color: options.color, weight: options.weight, smoothFactor: 0, interactive: false,
            }).addTo(this.drawing) : null;
            if (draggable) {
                this.updateDraftLabel(shape);
                const element = shape.getElement();
                element.addEventListener("pointerdown", event => this.startPolygonDrag(event, shape));
                element.addEventListener("pointermove", event => this.movePolygon(event));
                element.addEventListener("pointerup", event => {
                    if (this.polygonDrag?.pointerId !== event.pointerId) return;
                    this.movePolygon(event);
                    const moved = this.polygonDrag.moved;
                    this.finishPolygonDrag(false);
                    // Keep the original target until its click arrives; a drag is never an added vertex.
                    if (moved) this.render(this.draft);
                });
                element.addEventListener("pointercancel", this.cancelDrag);
                element.addEventListener("lostpointercapture", this.cancelDrag);
                shape.on("click", this.click);
            }
        }
        vertices.forEach((point, index) => this.addVertexMarker(point, index));
        if (changed && !draft.isNew) this.focusTextField("name");
        if (changed && draft.isNew) this.map.getContainer().focus({preventScroll: true});
    }

    /**
     * Add one draggable, keyboard-operable vertex to the draft display.
     * @param {number[]} point Longitude and latitude.
     * @param {number} index Vertex index; zero is the blue closing vertex.
     * @return {void}
     */
    addVertexMarker(point, index) {
        const close = index === 0 && this.draft.isNew && this.draft.polygon.vertices.length >= 3;
        const radius = close ? (this.leaflet.Browser.mobile ? 22 : 17) : 8;
        const marker = this.leaflet.marker([point[1], point[0]], {
            draggable: true, keyboard: true, bubblingMouseEvents: false,
            zIndexOffset: close ? 1100 : 1000,
            icon: this.leaflet.divIcon({ className: `annotation-vertex${index === 0 ? " is-first" : ""}${close ? " is-closable" : ""}`,
                iconSize: [radius * 2, radius * 2], iconAnchor: [radius, radius], html: "" }),
        }).addTo(this.drawing);
        this.vertexMarkers.push(marker);
        const element = marker.getElement();
        element.setAttribute("aria-label", close ? this.save.textContent : `Point ${index + 1}`);
        if (close) element.setAttribute("data-action", this.save.textContent);
        else element.title = "Drag to move. Right-click to remove this point.";
        marker.on("click", event => {
            this.leaflet.DomEvent.stopPropagation(event);
            if (close) this.onSave();
        });
        marker.on("contextmenu", event => {
            this.leaflet.DomEvent.stop(event.originalEvent);
            this.onDelete(index);
        });
        marker.on("drag", () => {
            const position = marker.getLatLng();
            // Update only the draft; rebuilding markers during drag loses pointer capture.
            this.draft.polygon.vertices[index] = [position.lng, position.lat];
            this.drawing.eachLayer(layer => {
                if (layer.setLatLngs) {
                    layer.setLatLngs(this.draft.polygon.vertices.map(([lng, lat]) => [lat, lng]));
                    if (layer !== this.outline && this.draft.polygon.vertices.length >= 3) {
                        this.updateDraftLabel(layer);
                    }
                }
            });
            this.labelLayout.schedule();
        });
        marker.on("dragend", () => {
            const position = marker.getLatLng();
            this.onMove(index, [position.lng, position.lat]);
        });
        element.addEventListener("keydown", event => {
            if (close && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault(); event.stopPropagation(); this.onSave();
            } else if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault(); event.stopPropagation(); this.onDelete(index);
            } else if (event.key === "Insert") {
                event.preventDefault(); event.stopPropagation();
                const vertices = this.draft.polygon.vertices;
                if (vertices.length < 2 || (vertices.length === 2 && index === 1)) return;
                const next = vertices[(index + 1) % vertices.length];
                const a = this.map.latLngToContainerPoint(marker.getLatLng());
                const b = this.map.latLngToContainerPoint([next[1], next[0]]);
                const midpoint = this.map.containerPointToLatLng(a.add(b).divideBy(2));
                this.onInsert(index + 1, [midpoint.lng, midpoint.lat]);
            } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
                event.preventDefault(); event.stopPropagation();
                const position = this.map.latLngToContainerPoint(marker.getLatLng());
                position.x += event.key === "ArrowLeft" ? -4 : event.key === "ArrowRight" ? 4 : 0;
                position.y += event.key === "ArrowUp" ? -4 : event.key === "ArrowDown" ? 4 : 0;
                const moved = this.map.containerPointToLatLng(position);
                this.onMove(index, [moved.lng, moved.lat]);
                this.vertexMarkers[index]?.getElement()?.focus();
            }
        });
    }

    /**
     * Capture a primary pointer inside the polygon and temporarily suspend map dragging.
     * @param {PointerEvent} event Pointer press on the draft's filled interior.
     * @param {Object} shape Leaflet polygon that will preview the translation.
     * @return {void}
     */
    startPolygonDrag(event, shape) {
        if (event.button !== 0 || !event.isPrimary || this.polygonDrag) return;
        this.clearEdgePreview();
        event.preventDefault();
        event.stopPropagation();
        const zoom = this.map.getZoom();
        const vertices = this.draft.polygon.vertices;
        this.polygonDrag = { pointerId: event.pointerId, element: event.currentTarget, shape,
            start: this.map.mouseEventToContainerPoint(event), zoom, vertices,
            projected: vertices.map(([lng, lat]) => this.map.project([lat, lng], zoom)),
            restoreMapDragging: this.map.dragging.enabled(), moved: false };
        this.map.dragging.disable();
        this.polygonDrag.element.setPointerCapture(event.pointerId);
        this.map.getContainer().classList.add("is-dragging-annotation");
    }

    /**
     * Translate all draft vertices by the same map-pixel offset, preserving its displayed shape.
     * @param {PointerEvent} event Movement of the captured pointer.
     * @return {void}
     */
    movePolygon(event) {
        const drag = this.polygonDrag;
        if (!drag || event.pointerId !== drag.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        const offset = this.map.mouseEventToContainerPoint(event).subtract(drag.start);
        if (!drag.moved && Math.hypot(offset.x, offset.y) < 3) return;
        drag.moved = true;
        const positions = drag.projected.map(point => this.map.unproject(point.add(offset), drag.zoom));
        this.draft.polygon.vertices = positions.map(point => [point.lng, point.lat]);
        drag.shape.setLatLngs(positions);
        this.outline?.setLatLngs(positions);
        this.updateDraftLabel(drag.shape);
        this.labelLayout.schedule();
        positions.forEach((point, index) => this.vertexMarkers[index].setLatLng(point));
    }

    /**
     * End a polygon drag, restoring pointer ownership and optionally undoing just this gesture.
     * Saved polygons remain unchanged until the user finishes editing.
     * @param {boolean} cancelled Whether to restore the vertices from before the drag.
     * @return {void}
     */
    finishPolygonDrag(cancelled) {
        const drag = this.polygonDrag;
        if (!drag) return;
        this.polygonDrag = null;
        if (cancelled) this.draft.polygon.vertices = drag.vertices;
        if (drag.element.hasPointerCapture(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
        if (drag.restoreMapDragging) this.map.dragging.enable();
        this.map.getContainer().classList.remove("is-dragging-annotation");
        if (drag.moved) {
            this.suppressClick = true;
            clearTimeout(this.clickReset);
            this.clickReset = setTimeout(() => { this.suppressClick = false; }, 0);
        }
    }

    /**
     * Find the nearest displayed edge within ten screen pixels, clear of existing vertex handles.
     * Two vertices form one open segment; three or more include the closing edge. The returned
     * index keeps the first vertex first, even when inserting on the closing edge.
     * @param {Object} point Leaflet point in map-container pixels.
     * @return {{index:number,position:number[]}|null} Insertion index and longitude/latitude, or no hit.
     */
    findEdgeInsertion(point) {
        const vertices = this.draft?.polygon.vertices ?? [];
        if (vertices.length < 2) return null;
        const projected = vertices.map(([lng, lat]) => this.map.latLngToContainerPoint([lat, lng]));
        if (projected.some(vertex => vertex.distanceTo(point) <= VERTEX_HANDLE_CLEARANCE_PIXELS)) return null;
        let nearest = null;
        let distance = EDGE_INSERTION_DISTANCE_PIXELS;
        const edgeCount = vertices.length === 2 ? 1 : vertices.length;
        for (let index = 0; index < edgeCount; index += 1) {
            const a = projected[index], b = projected[(index + 1) % projected.length];
            const candidate = this.leaflet.LineUtil.closestPointOnSegment(point, a, b);
            if (candidate.distanceTo(a) <= VERTEX_HANDLE_CLEARANCE_PIXELS ||
                candidate.distanceTo(b) <= VERTEX_HANDLE_CLEARANCE_PIXELS) continue;
            const candidateDistance = candidate.distanceTo(point);
            if (candidateDistance <= distance) {
                distance = candidateDistance;
                const position = this.map.containerPointToLatLng(candidate);
                nearest = { index: index + 1, position: [position.lng, position.lat] };
            }
        }
        return nearest;
    }

    /**
     * Show a translucent vertex at the cursor's closest edge without capturing map gestures.
     * Hover over controls or handles, active drags and touch movement leave no preview.
     * @param {PointerEvent} event Pointer movement within the map container.
     * @return {void}
     */
    showEdgePreview(event) {
        if (!this.draft || this.draft.review || this.polygonDrag || event.buttons !== 0 || event.pointerType === "touch" ||
            event.target.closest(".annotation-vertex, .annotation-editor-strip, .leaflet-control")) {
            this.clearEdgePreview();
            return;
        }
        const insertion = this.findEdgeInsertion(this.map.mouseEventToContainerPoint(event));
        if (!insertion) { this.clearEdgePreview(); return; }
        const [lng, lat] = insertion.position;
        if (!this.edgePreview) {
            this.edgePreview = this.leaflet.marker([lat, lng], {
                interactive: false, keyboard: false, zIndexOffset: 900,
                icon: this.leaflet.divIcon({ className: "annotation-vertex-preview", iconSize: [14, 14], iconAnchor: [7, 7], html: "" }),
            }).addTo(this.drawing);
            this.edgePreview.getElement().setAttribute("aria-hidden", "true");
        } else this.edgePreview.setLatLng([lat, lng]);
        this.map.getContainer().classList.add("is-inserting-annotation-vertex");
    }

    /** Remove an obsolete hover preview without changing draft geometry. @return {void} */
    clearEdgePreview() {
        if (this.edgePreview) { this.drawing.removeLayer(this.edgePreview); this.edgePreview = null; }
        this.map.getContainer().classList.remove("is-inserting-annotation-vertex");
    }

    /**
     * Focus a text field without resetting draft values; select the name only on explicit entry.
     * @param {"name"|"note"} field Field requested by the polygon name/note control.
     * @param {boolean} [selectName=true] Select the name for easy replacement.
     * @return {void}
     */
    focusTextField(field, selectName = true) {
        if (field === "note") this.showNotes(true);
        const input = field === "note" ? this.polygonNote : this.polygonName;
        input.focus({ preventScroll: true });
        if (field === "name" && selectName) input.select();
    }

    /** Refresh labels from private draft text without rebuilding fields or vertex handles. @return {void} */
    refreshDraftLabels() {
        if (!this.draft) return;
        this.drawing.eachLayer(layer => {
            if (layer.setLatLngs && this.draft.polygon.vertices.length >= 3) {
                this.updateDraftLabel(layer);
            }
        });
        this.labelLayout.schedule();
    }

    /** Release map listeners, draft markers and editing-mode presentation. @return {void} */
    destroy() {
        this.render(null);
        this.labelLayout.unregister(this);
        this.map.off("click", this.click);
        this.map.off("movestart zoomstart", this.clearPreview);
        this.map.getContainer().removeEventListener("pointermove", this.previewEdge);
        this.map.getContainer().removeEventListener("pointerleave", this.clearPreview);
        this.map.off("zoomstart", this.cancelDrag);
        this.document.defaultView.removeEventListener("blur", this.cancelDrag);
        clearTimeout(this.clickReset);
        this.document.removeEventListener("keydown", this.keydown, true);
        this.strip.remove();
    }
}

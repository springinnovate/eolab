/** Retained controls for a polygon layer's map card and editor. */
import { matchingAnnotationPolygons } from "./model.js";

/**
 * Confirm losing the last device copy, with an option to download before deciding.
 * @param {Document} document App document.
 * @param {import("./model.js").AnnotationLayer} layer Saved drawing or view with pending changes.
 * @param {()=>void} download Offer the saved polygons as GeoJSON.
 * @param {()=>void} remove Delete the local copy or discard pending changes.
 * @return {void}
 */
export function confirmDrawingRemoval(document, layer, download, remove) {
    /** @param {string} text Action label. @param {()=>void} action Dialog choice. @return {HTMLButtonElement} Dialog control. */
    function button(text, action) {
        const control = document.createElement("button");
        control.type = "button";
        control.className = "secondary-button";
        control.textContent = text;
        control.addEventListener("click", action);
        return control;
    }
    const dialog = document.createElement("dialog");
    dialog.className = "annotation-download-dialog";
    const heading = document.createElement("h2");
    heading.id = "drawing-removal-heading";
    heading.textContent = layer.drawingSource ? `Remove “${layer.name}”?` : `Delete “${layer.name}”?`;
    dialog.setAttribute("aria-labelledby", heading.id);
    const warning = document.createElement("p");
    warning.id = "drawing-removal-warning";
    warning.textContent = layer.drawingSource
        ? "Removing this drawing discards changes saved only on this device. Download the polygons first to keep those changes."
        : "This deletes the drawing and its polygons on this device. Download the polygons first to keep a copy.";
    dialog.setAttribute("aria-describedby", warning.id);
    const actions = document.createElement("div");
    actions.className = "annotation-download-actions";
    actions.append(button("Cancel", () => dialog.close()),
        button("Download", () => { dialog.close(); download(); }),
        button(layer.drawingSource ? "Discard changes and remove" : "Delete drawing layer", () => { dialog.close(); remove(); }));
    dialog.append(heading, warning, actions);
    dialog.addEventListener("close", () => dialog.remove(), {once: true});
    document.body.append(dialog);
    dialog.showModal();
}

/** Present a local or shared annotation layer and forward actions to its owner. */
export class AnnotationLayerControls {
    /**
     * Build stable controls for the map card and editor. Render names and notes as plain text.
     * @param {Document} document Browser document.
     * @param {import("./model.js").AnnotationLayer} layer Annotation data.
     * @param {Object} actions Map card and editor actions handled by the layer owner.
     * @param {()=>void} actions.open Reveal this layer in the annotation panel.
     * @param {()=>void} actions.editGeometry Select a polygon on the map or draw a new one.
     * @param {(id:string,field?:"name"|"note")=>void} actions.edit Edit a polygon, optionally focusing its name or notes.
     * @param {()=>void} actions.filter Open the layer filter.
     * @param {(id:string)=>void} actions.removePolygon Delete a polygon with Undo.
     * @param {()=>void} actions.change Save changed styles and update the map.
     * @param {(opacity:number)=>void} actions.opacity Set the whole layer's opacity.
     * @param {()=>void} actions.exportGeoJSON Open the filename dialog to download saved polygons.
     * @param {()=>void} actions.share Share this layer in a session.
     * @param {(color:string)=>void} actions.color Save your shared polygon color.
     * @param {()=>void} actions.renameContributor Open your shared-layer name for editing.
     * @param {()=>void} actions.recover Offer to keep a personal copy and resume sharing.
     * @param {(id:string)=>void} actions.zoomToContributor Fit the map to a contributor's saved polygons in this layer.
     */
    constructor(document, layer, actions) {
        this.document = document;
        this.layer = layer;
        this.actions = actions;
        this.root = document.createElement("div");
        this.root.className = "annotation-layer-controls";
        this.inspection = document.createElement("section");
        this.inspection.className = "annotation-polygon-inspection";
        this.inspection.hidden = true;
        this.root.append(this.inspection);
        const buttons = document.createElement("div");
        buttons.className = "annotation-actions";
        this.viewPolygons = this.button("View polygons", actions.open);
        this.viewPolygons.dataset.layerCommandIcon = "view-polygons";
        this.viewPolygons.setAttribute("aria-controls", "annotations-panel");
        this.draw = this.button("Edit geometry", actions.editGeometry);
        this.draw.title = "Edit a polygon on the map or draw a new one.";
        this.draw.dataset.layerCommandIcon = "edit-geometry";
        this.download = this.button("Download", actions.exportGeoJSON);
        this.download.dataset.layerCommandIcon = "download";
        this.download.setAttribute("aria-haspopup", "dialog");
        this.download.title = "Download all saved polygons as GeoJSON, including polygons hidden by the filter.";
        this.cardActions = document.createElement("div");
        this.cardActions.className = "map-layer-menu-group";
        this.members = this.details("Contributors"); this.members.className = "shared-annotation-members"; this.members.hidden = true;
        this.memberList = document.createElement("ul"); this.members.append(this.memberList);
        this.renameContributor = this.button("Change your name", () => actions.renameContributor());
        this.renameContributor.hidden = true;
        this.members.append(this.renameContributor);
        this.sharedStatus = document.createElement("span"); this.sharedStatus.className = "shared-annotation-status"; this.sharedStatus.setAttribute("role", "status");
        this.resumeSharing = this.button("Resume sharing…", () => actions.recover());
        this.resumeSharing.setAttribute("aria-haspopup", "dialog");
        this.resumeSharing.hidden = true;
        this.cardActions.append(this.draw, this.download, this.resumeSharing, this.members, this.sharedStatus);
        this.share = this.button("Invite contributors…", actions.share);
        this.share.dataset.layerCommandIcon = "share";
        this.share.title = "Share this drawing so others can see and add polygons.";
        buttons.append(this.share);
        this.root.append(buttons);
        this.appearance = document.createElement("div");
        this.appearance.className = "drawing-appearance";
        this.sharedAppearance = document.createElement("fieldset");
        this.localAppearance = document.createElement("fieldset");
        for (const [group, label] of [[this.sharedAppearance, "Shared with everyone"], [this.localAppearance, "Your view only"]]) {
            group.className = "annotation-style-group";
            const legend = document.createElement("legend");
            legend.textContent = label;
            legend.hidden = true;
            group.append(legend);
            this.appearance.append(group);
        }
        this.styleInputs = {};
        for (const [key, label, type] of [["color", "Fill color", "color"], ["outline", "Outline color", "color"],
            ["weight", "Outline width", "number"], ["fillOpacity", "Fill opacity (%)", "number"], ["labels", "Show label", "checkbox"]]) {
            const initial = key === "fillOpacity" ? Number((layer.style[key] * 100).toPrecision(15)) : layer.style[key];
            const wrapper = this.createLabeledInput(label, type, initial, value => {
                if (this.appearance.hidden) return;
                if (key === "color" && this.collaborating) { actions.color(value); return; }
                layer.style[key] = key === "fillOpacity" ? Number(value) / 100 : type === "number" ? Number(value) : value;
                if (key === "color") for (const polygon of layer.polygons) delete polygon.contributorColor;
                actions.change();
            });
            const input = wrapper.querySelector("input");
            if (type === "number") { input.min = "0"; input.max = key === "weight" ? "10" : "100"; input.step = key === "weight" ? "0.5" : "any"; }
            if (key === "labels") wrapper.title = "Show the contributor, polygon name and up to six lines of notes. Open the polygon to read the full note.";
            this.styleInputs[key] = input;
            (key === "color" ? this.sharedAppearance : this.localAppearance).append(wrapper);
        }
        this.colorStatus = document.createElement("span");
        this.colorStatus.className = "annotation-color-status";
        this.colorStatus.id = `annotation-color-status-${layer.id}`;
        this.colorStatus.hidden = true;
        this.sharedAppearance.append(this.colorStatus);
        this.styleInputs.color.setAttribute("aria-describedby", this.colorStatus.id);
        const opacity = this.createLabeledInput("Layer opacity (%)", "range", layer.opacity * 100, value => {
            if (!this.appearance.hidden) {
                this.showOpacity(Number(value) / 100);
                actions.opacity(Number(value) / 100);
            }
        });
        this.opacity = opacity.querySelector("input");
        this.opacity.min = "0"; this.opacity.max = "100"; this.opacity.step = "any";
        this.opacity.addEventListener("input", () => this.opacity.setAttribute("aria-valuetext", this.opacity.value + "%"));
        this.showOpacity(layer.opacity);
        this.localAppearance.append(opacity);
        this.filter = this.details("Filter polygons");
        this.filter.append(this.button("Edit filter", actions.filter));
        this.polygons = this.details("Polygons");
        this.polygons.open = true;
        this.polygonList = document.createElement("ul");
        this.polygons.append(this.polygonList);
        this.root.append(this.filter, this.polygons);
        this.refresh();
    }

    /**
     * Show a clicked polygon before the layer controls, with owner-only editing actions.
     * Preserve the existing polygon lists and forward every mutation to their usual actions.
     * @param {{layerId:string,layerName:string,polygon:import("./model.js").AnnotationPolygon,canEdit:boolean}} hit Selected polygon and owner's permission decision.
     * @param {{layerId:string,layerName:string,polygon:import("./model.js").AnnotationPolygon,canEdit:boolean}[]} matches Top-first polygons at the last click, across annotation layers.
     * @param {(index:number)=>void} select Choose a different overlapping polygon.
     * @param {boolean} [emphasize=false] Briefly highlight an explicit map or overlap selection, respecting reduced motion.
     * @return {void}
     */
    showPolygonInspection(hit, matches, select, emphasize = false) {
        const signature = JSON.stringify([hit, matches]);
        if (!this.inspection.hidden && this.inspectionSignature === signature) return;
        this.inspectionSignature = signature;
        const { polygon, canEdit } = hit;
        const selected = this.document.createElement("p");
        selected.className = "annotation-selection-caption";
        selected.textContent = "Selected polygon";
        const heading = this.document.createElement("h3");
        heading.textContent = polygon.name;
        const author = this.document.createElement("p");
        author.textContent = canEdit ? (polygon.contributor ?? "Your polygon") :
            (polygon.contributor ?? "Contributor") + " · Read-only polygon";
        const note = this.document.createElement("p");
        note.className = "annotation-inspected-note";
        note.textContent = polygon.note ?? "";
        note.hidden = !polygon.note;
        this.inspection.replaceChildren(selected, heading, author, note);
        if (canEdit) this.inspection.append(this.polygonActions(polygon));
        if (matches.length > 1) {
            const label = this.document.createElement("label");
            label.textContent = `${matches.length} polygons at this location`;
            const choices = this.document.createElement("select");
            matches.forEach((match, index) => {
                const option = this.document.createElement("option");
                option.value = String(index);
                option.textContent = `${match.layerName} · ${match.polygon.name}${match.polygon.contributor ? ` — ${match.polygon.contributor}` : ""}`;
                choices.append(option);
            });
            choices.value = String(matches.findIndex(match => match.layerId === hit.layerId && match.polygon.id === polygon.id));
            choices.addEventListener("change", () => select(Number(choices.value)));
            label.append(choices);
            this.inspection.append(label);
        }
        this.inspection.hidden = false;
        if (emphasize && !this.document.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            this.selectionHighlight?.cancel();
            this.selectionHighlight = this.inspection.animate([
                { boxShadow: "0 0 0 4px var(--brand)" },
                { boxShadow: "0 0 0 0 transparent" },
            ], { duration: 900, easing: "ease-out" });
        }
    }

    /** Hide click details without changing the layer's retained editor fields. @return {void} */
    clearPolygonInspection() {
        this.selectionHighlight?.cancel();
        this.selectionHighlight = null;
        this.inspection.hidden = true;
        this.inspectionSignature = null;
    }

    /**
     * Create a label containing text and an input, and connect valid edits to onChange.
     * Appearance controls apply changes when the new value is valid.
     * The label text is inserted as plain text, never HTML.
     * @param {string} label Accessible and visible label.
     * @param {string} type HTML input type.
     * @param {string|number|boolean} value Initial value.
     * @param {(value:string|boolean)=>void} onChange Receives the edited value, or checked state for a checkbox.
     * @return {HTMLLabelElement} Wrapper containing the visible label text and its input.
     */
    createLabeledInput(label, type, value, onChange) {
        const wrapper = this.document.createElement("label");
        wrapper.className = "annotation-field";
        const text = this.document.createElement("span");
        text.textContent = label;
        const input = this.document.createElement("input");
        input.type = type;
        if (type === "checkbox") input.checked = value;
        else input.value = value;
        input.addEventListener("change", () => {
            if (input.validity && !input.validity.valid) { input.reportValidity(); return; }
            onChange(type === "checkbox" ? input.checked : input.value);
        });
        wrapper.append(text, input);
        return wrapper;
    }

    /** Identify the layer for each repeated map command after a rename.
     * @return {void}
     */
    refreshCommandLabels() {
        for (const button of [this.viewPolygons, this.draw, this.download]) {
            button.setAttribute("aria-label", `${button.textContent.trim()}: ${this.layer.name}`);
        }
    }

    /** Check whether detaching this drawing needs a separate download decision.
     * @return {boolean} True when saved polygons have no other durable copy.
     */
    needsRemovalDecision() {
        return !this.collaborating && this.layer.polygons.length > 0 &&
            (!this.layer.drawingSource || Boolean(this.layer.drawingSource.pending));
    }

    /** Offer a GeoJSON download before discarding saved polygons that only exist on this device.
     * @param {()=>void} remove Use the map’s ordinary removal and Undo flow.
     * @return {void}
     */
    requestRemoval(remove) {
        if (!this.needsRemovalDecision()) {
            remove();
            return;
        }
        confirmDrawingRemoval(this.document, this.layer, this.actions.exportGeoJSON, remove);
    }

    /**
     * Create a layer action button.
     * @param {string} text Visible action.
     * @param {()=>void} onClick Action callback.
     * @return {HTMLButtonElement} Button.
     */
    button(text, onClick) {
        const button = this.document.createElement("button");
        button.type = "button";
        button.className = "secondary-button";
        button.textContent = text;
        button.addEventListener("click", onClick);
        return button;
    }

    /**
     * Create an initially collapsed disclosure.
     * @param {string} text Disclosure heading.
     * @return {HTMLDetailsElement} Disclosure.
     */
    details(text) {
        const details = this.document.createElement("details");
        const summary = this.document.createElement("summary");
        summary.textContent = text;
        details.append(summary);
        return details;
    }

    /** Show the current layer opacity as a percentage without applying another edit.
     * @param {number} opacity Fraction stored on the map layer.
     * @return {void}
     */
    showOpacity(opacity) {
        this.opacity.value = String(Number((opacity * 100).toPrecision(15)));
        this.opacity.setAttribute("aria-valuetext", this.opacity.value + "%");
    }

    /**
     * Refresh polygon rows and appearance after a committed edit or undo.
     * @param {string|null} [focusPolygon=null] Polygon whose name button should receive focus.
     * @return {void}
     */
    refresh(focusPolygon = null) {
        this.refreshCommandLabels();
        for (const [key, input] of Object.entries(this.styleInputs)) {
            if (input.type === "checkbox") input.checked = this.layer.style[key];
            else input.value = key === "fillOpacity" ? Number((this.layer.style[key] * 100).toPrecision(15)) : this.layer.style[key];
        }
        this.showOpacity(this.layer.opacity);
        const polygons = matchingAnnotationPolygons(this.layer);
        const filtered = this.layer.filter.enabled && !!this.layer.filter.rules.length;
        this.polygons.querySelector("summary").textContent = (this.collaborating ? "Your polygons · " : "") + (filtered
            ? `${polygons.length} of ${this.layer.polygons.length} polygons` : `${polygons.length} ${polygons.length === 1 ? "polygon" : "polygons"}`);
        this.polygonList.replaceChildren(...polygons.map(polygon => this.polygonRow(polygon)));
        if (!polygons.length) {
            const empty = this.document.createElement("li");
            empty.textContent = filtered ? "No polygons match the filter." : this.readOnlyDrawing
                ? "This saved drawing has no polygons. Its owner can add them."
                : this.collaborating
                ? "Contributors can see polygons you save."
                : "Choose Edit geometry to draw a polygon.";
            this.polygonList.append(empty);
        }
        if (focusPolygon) {
            this.polygons.open = true;
            this.polygonList.querySelector(`[data-polygon-id="${focusPolygon}"] button`)?.focus();
        }
    }

    /** Show source edit permission without restricting this view's filters or appearance.
     * @param {boolean} canEdit Whether the current browser owns the reusable drawing.
     * @return {void}
     */
    setDrawingSource(canEdit) {
        this.readOnlyDrawing = !canEdit;
        this.draw.disabled = !canEdit;
        this.share.hidden = true;
        this.sharedStatus.textContent = canEdit ? "Polygon edits appear in every map using this drawing." : "Only the owner can edit this drawing.";
        this.refresh();
    }

    /** Refresh shared details and appearance controls without interrupting keyboard navigation.
     * Peer polygons remain read-only; local opacity affects everyone's polygons only on this map.
     * @param {{canContribute:boolean,canRecover:boolean,code:string,status:string,error:boolean,colorStatus:"pending"|"retrying"|null,contributors:Array<{
     *     id:string,name:string,color:string,polygonCount:number,own:boolean}>}} data Current shared layer and contributors.
     * @param {Array<{name:string,note:string,contributor:string}>} polygons Saved polygons from other contributors.
     * @return {void}
     */
    setCollaboration(data, polygons) {
        this.sharedAppearance.hidden = data.canContribute === false;
        if (!this.collaborating) {
            this.collaborating = true;
            this.share.textContent = "Copy join code";
            this.appearance.classList.add("has-shared-color");
            this.sharedAppearance.querySelector("legend").hidden = false;
            this.localAppearance.querySelector("legend").hidden = false;
            this.styleInputs.fillOpacity.parentElement.querySelector("span").textContent = "Layer fill opacity (%)";
            this.styleInputs.fillOpacity.parentElement.title = "Adjust the fill of all polygons on your map.";
            this.refresh();
        }
        const colorInput = this.styleInputs.color;
        colorInput.parentElement.querySelector("span").textContent = "Your polygon color";
        colorInput.value = data.contributors.find(person => person.own)?.color ?? this.layer.style.color;
        colorInput.parentElement.title = "Changes the color of your polygons for everyone.";
        this.showColorStatus(data.colorStatus);
        this.members.hidden = false;
        this.renameContributor.hidden = !data.contributors.some(person => person.own);
        if (this.share.parentElement !== this.cardActions) this.cardActions.insertBefore(this.share, this.members);
        this.share.title = data.code ? `Copy join code: ${data.code}` : "Copy this layer's join code";
        this.sharedStatus.textContent = data.status;
        this.sharedStatus.classList.toggle("is-error", !!data.error);
        if (data.canRecover && this.resumeSharing.hidden) this.cardActions.insertBefore(this.sharedStatus, this.resumeSharing);
        if (!data.canRecover && !this.resumeSharing.hidden) this.cardActions.append(this.sharedStatus);
        this.resumeSharing.hidden = !data.canRecover;
        const people = JSON.stringify(data.contributors);
        if (this.peopleSignature !== people) {
            const previous = [...this.memberList.querySelectorAll("button")];
            const focusedIndex = previous.findIndex(button => button === this.document.activeElement);
            this.peopleSignature = people;
            this.members.querySelector("summary").textContent = `${data.contributors.length} ${data.contributors.length === 1 ? "contributor" : "contributors"}`;
            this.memberList.replaceChildren(...data.contributors.map(person => {
                const row = this.document.createElement("li");
                const swatch = this.document.createElement("span");
                swatch.className = "annotation-contributor-color";
                swatch.style.backgroundColor = person.color;
                swatch.setAttribute("aria-hidden", "true");
                const zoom = this.button("Zoom to", () => this.actions.zoomToContributor(person.id));
                zoom.dataset.contributorId = person.id;
                zoom.classList.add("annotation-contributor-zoom");
                zoom.setAttribute("aria-label", `Zoom to ${person.name}'s polygons in ${this.layer.name}`);
                zoom.disabled = person.polygonCount === 0;
                zoom.title = zoom.disabled ? "No polygons to zoom to" : "Zoom to all saved polygons from this contributor";
                row.append(swatch, `${person.name}${person.own ? " (you)" : ""} · ${person.polygonCount} ${person.polygonCount === 1 ? "polygon" : "polygons"}`, zoom); return row;
            }));
            if (focusedIndex >= 0) {
                const buttons = [...this.memberList.querySelectorAll("button")];
                const focusedId = previous[focusedIndex].dataset.contributorId;
                const index = buttons.findIndex(button => button.dataset.contributorId === focusedId);
                const start = index < 0 ? focusedIndex : index;
                const target = buttons.slice(start).find(button => !button.disabled)
                    ?? buttons.slice(0, start).findLast(button => !button.disabled)
                    ?? this.members.querySelector("summary");
                target.focus({ preventScroll: true });
            }
        }
        if (!this.remotePolygons) { this.remotePolygons = this.details("Other contributors' polygons"); this.root.append(this.remotePolygons); }
        if (this.receivedPolygons !== polygons) {
            this.receivedPolygons = polygons;
            const list = this.document.createElement("ul");
            for (const polygon of polygons) {
                const row = this.document.createElement("li"); row.textContent = `${polygon.name} — ${polygon.contributor}${polygon.note ? `: ${polygon.note}` : ""}`; list.append(row);
            }
            this.remotePolygons.replaceChildren(this.remotePolygons.querySelector("summary"), list);
            this.remotePolygons.hidden = polygons.length === 0;
        }
    }

    /** Describe an unconfirmed color beside its field without duplicating the layer's live announcements.
     * @param {"pending"|"retrying"|null} status Progress of this contributor's color change.
     * @return {void}
     */
    showColorStatus(status) {
        this.colorStatus.textContent = status === "retrying" ? "Color not shared yet. EOLab will retry."
            : status === "pending" ? "Saving your color…" : "";
        this.colorStatus.hidden = !this.colorStatus.textContent;
        this.colorStatus.classList.toggle("is-error", status === "retrying");
    }

    /** Bring the drawing action into view after the user connects to a session.
     * @return {void}
     */
    revealDrawing() {
        this.draw.scrollIntoView({ block: "nearest" });
        this.draw.focus({ preventScroll: true });
    }

    /** Identify the saved polygon targeted by each list or inspection command.
     * @param {import("./model.js").AnnotationPolygon} polygon Editable polygon.
     * @return {HTMLDivElement} Commands for changing or deleting this polygon.
     */
    polygonActions(polygon) {
        const actions = this.document.createElement("div");
        actions.className = "annotation-actions";
        const edit = this.button("Edit polygon", () => this.actions.edit(polygon.id));
        edit.title = "Edit shape, name and notes";
        edit.ariaLabel = `Edit polygon: ${polygon.name}`;
        const remove = this.button("Delete polygon", () => this.actions.removePolygon(polygon.id));
        remove.ariaLabel = `Delete polygon: ${polygon.name}`;
        actions.append(edit, remove);
        return actions;
    }

    /**
     * Show a saved polygon’s name and notes and the available editing commands.
     * @param {import("./model.js").AnnotationPolygon} polygon Saved polygon.
     * @return {HTMLLIElement} Annotation row.
     */
    polygonRow(polygon) {
        const row = this.document.createElement("li");
        row.dataset.polygonId = polygon.id;
        const name = this.document.createElement("strong");
        name.className = "annotation-row-name";
        name.textContent = polygon.name;
        row.append(name);
        if (polygon.note) {
            const note = this.document.createElement("p");
            note.className = "annotation-note-preview";
            note.textContent = polygon.note;
            row.append(note);
        }
        if (!this.readOnlyDrawing) row.append(this.polygonActions(polygon));
        return row;
    }

    /**
     * Expand and focus a requested control after the owner reveals this layer in the annotation panel.
     * @param {"filter"|"info"} control Requested control.
     * @return {void}
     */
    open(control) {
        const details = control === "filter" ? this.filter : this.polygons;
        details.open = true;
        details.scrollIntoView({ block: "nearest" });
        (details.querySelector("input") ?? details.querySelector("summary"))?.focus();
    }

    /** Show or close this drawing's appearance controls independently of contribution rights.
     * @param {boolean} enabled Whether visitors may change this layer's style.
     * @return {void}
     */
    setStyleEditingEnabled(enabled) {
        this.appearance.hidden = !enabled;
    }
}

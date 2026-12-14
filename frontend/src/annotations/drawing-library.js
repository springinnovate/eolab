/** Personal drawing sources available from Add data on this device. */
import { MAX_ANNOTATION_NAME_LENGTH } from "./model.js";

/** Show device drawings independently of which ones are currently on the map. */
export class DrawingLibrary {
    /**
     * Connect the mounted search and list to the annotation controller.
     * @param {Document} document App document.
     * @param {Object} actions Device drawing commands.
     * @param {()=>void} actions.search Refresh the filtered results.
     * @param {(id:string)=>void} actions.add Add a saved drawing to the map.
     * @param {(id:string)=>void} actions.reveal Reveal its Map layers row.
     * @param {(id:string)=>void} actions.draw Edit a saved polygon or draw another.
     * @param {(id:string,name:string)=>void} actions.rename Change the saved layer name.
     * @param {(id:string)=>void} actions.remove Remove only the map view.
     * @param {(id:string)=>void} actions.download Download the saved polygons.
     * @param {(id:string)=>void} actions.delete Confirm deletion of the saved copy.
     */
    constructor(document, actions) {
        this.document = document;
        this.actions = actions;
        this.search = document.querySelector("#find-drawing");
        this.search.addEventListener("input", actions.search);
        this.status = document.querySelector(".drawing-source-status");
        this.list = document.querySelector("#drawing-layer-list");
    }

    /**
     * Show matching layers with their polygon counts and current map actions.
     * @param {import("./model.js").AnnotationLayer[]} layers Personal device layers.
     * @param {Set<string>} attached Identifiers currently on the map.
     * @param {string} message Loading or storage error, if any.
     * @return {void}
     */
    render(layers, attached, message) {
        const query = this.search.value.trim().toLocaleLowerCase();
        const matches = layers.filter(layer => layer.name.toLocaleLowerCase().includes(query));
        this.status.textContent = message || (matches.length ? "Saved on this device" :
            layers.length ? "No drawing layers match your search." : "No drawing layers saved on this device.");
        this.list.replaceChildren(...matches.map(layer => this.row(layer, attached.has(layer.id))));
    }

    /**
     * Offer the next map action and keep less frequent operations under Manage.
     * @param {import("./model.js").AnnotationLayer} layer Saved drawing.
     * @param {boolean} attached Whether this drawing is on the map.
     * @return {HTMLElement} Drawing list entry.
     */
    row(layer, attached) {
        const row = this.document.createElement("article");
        row.className = "drawing-source";
        const title = this.document.createElement("strong");
        title.textContent = layer.name;
        title.style.setProperty("--drawing-color", layer.style.color);
        const count = this.document.createElement("span");
        count.textContent = `${layer.polygons.length} ${layer.polygons.length === 1 ? "polygon" : "polygons"}`;
        const menu = this.document.createElement("details");
        const summary = this.document.createElement("summary");
        summary.textContent = "Manage";
        summary.setAttribute("aria-label", `Manage ${layer.name}`);
        const name = this.document.createElement("input");
        name.type = "text";
        name.maxLength = MAX_ANNOTATION_NAME_LENGTH;
        name.value = layer.name;
        name.setAttribute("aria-label", "Layer name");
        name.hidden = true;
        name.addEventListener("blur", () => {
            name.hidden = true;
            title.hidden = false;
            if (name.value.trim() && name.value.trim() !== layer.name) this.actions.rename(layer.id, name.value.trim());
            else name.value = layer.name;
        });
        name.addEventListener("keydown", event => {
            if (event.key === "Escape") name.value = layer.name;
            if (event.key === "Escape" || event.key === "Enter") {
                event.stopPropagation();
                name.blur();
            }
        });
        menu.append(summary, this.button("Rename layer", layer, () => {
            menu.open = false;
            title.hidden = true;
            name.hidden = false;
            name.focus();
            name.select();
        }));
        if (layer.originalName) {
            menu.append(this.button("Restore original name", layer, id => this.actions.rename(id, layer.originalName)));
        }
        menu.append(this.button("Download", layer, this.actions.download));
        if (attached) menu.append(this.button("Remove from map", layer, this.actions.remove));
        menu.append(this.button("Delete drawing layer…", layer, this.actions.delete));
        row.append(title, name, count, attached ? this.button("On map →", layer, this.actions.reveal)
            : this.button("Add to map", layer, this.actions.add));
        if (attached) row.append(this.button("Edit geometry", layer, this.actions.draw));
        row.append(menu);
        return row;
    }

    /**
     * Identify the target layer to screen readers when several rows have the same command.
     * @param {string} label Visible command.
     * @param {import("./model.js").AnnotationLayer} layer Target drawing.
     * @param {(id:string)=>void} run Command for this drawing.
     * @return {HTMLButtonElement} List command.
     */
    button(label, layer, run) {
        const button = this.document.createElement("button");
        button.type = "button";
        button.className = "sheet-action";
        button.textContent = label;
        button.setAttribute("aria-label", `${label === "On map →" ? "On map, show in Map layers" : label} — ${layer.name}`);
        button.addEventListener("click", () => run(layer.id));
        return button;
    }
}

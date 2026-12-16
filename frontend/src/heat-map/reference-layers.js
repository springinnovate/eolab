/** Keep reference visibility local to one visit to heat map mode. */

/** @typedef {{key:string,label:string,visible:boolean,opacity:number,legend:Object,canShowAsReference?:boolean}} ReferenceLayer */

/** Display independent reference switches without changing the ordinary layer stack or raster inputs. */
export class HeatMapReferences {
    /** Connect the reference section to the existing map symbols and overlay selection.
     * @param {Document} doc Page containing the heat map tool.
     * @param {(doc:Document,legend:Object,opacity:number)=>Element|null} swatch Build the current layer symbol.
     * @param {(keys:string[])=>void} show Display the selected retained layers above the heat map.
     */
    constructor(doc, swatch, show) {
        this.doc = doc;
        this.swatch = swatch;
        this.show = show;
        this.rows = new Map();
        this.section = doc.getElementById("heat-references");
        this.list = doc.getElementById("heat-reference-list");
        const toggle = doc.getElementById("heat-reference-toggle");
        toggle.addEventListener("click", () => {
            this.list.hidden = !this.list.hidden;
            toggle.setAttribute("aria-expanded", String(!this.list.hidden));
        });
    }

    /** Apply the switches in map order without editing source visibility. @return {void} */
    showSelected() {
        this.show([...this.rows].filter(([, row]) => row.input.checked).map(([key]) => key));
    }

    /** Create a switch with the layer’s ordinary visibility as its initial value.
     * @param {boolean} visible Whether the layer was visible on entry.
     * @return {{label:HTMLLabelElement,input:HTMLInputElement,symbol:HTMLSpanElement,name:HTMLSpanElement}} Reusable row controls.
     */
    createRow(visible) {
        const label = this.doc.createElement("label");
        const input = this.doc.createElement("input");
        input.type = "checkbox";
        input.className = "layer-eye";
        input.checked = visible;
        input.addEventListener("change", () => this.showSelected());
        const symbol = this.doc.createElement("span"), name = this.doc.createElement("span");
        label.append(input, symbol, name);
        return {label, input, symbol, name};
    }

    /** Offer layers that support independent display, preserving each retained switch and its focus.
     * @param {ReferenceLayer[]} layers Map snapshots in drawing order. Pass an empty list on exit.
     * @return {void} Removed choices are discarded so reentry starts with ordinary visibility.
     */
    setLayers(layers) {
        const references = layers.filter(layer => layer.canShowAsReference);
        const previous = this.rows;
        this.rows = new Map();
        this.section.hidden = references.length === 0;
        for (const [index, layer] of references.entries()) {
            const row = previous.get(layer.key) ?? this.createRow(layer.visible);
            this.rows.set(layer.key, row);
            row.name.textContent = layer.label;
            row.input.setAttribute("aria-label", layer.label + " visible");
            const key = this.swatch(this.doc, layer.legend, layer.opacity);
            row.symbol.replaceChildren(...(key ? [key] : []));
            if (this.list.children[index] !== row.label) this.list.insertBefore(row.label, this.list.children[index] ?? null);
        }
        for (const [key, row] of previous) if (!this.rows.has(key)) row.label.remove();
        this.showSelected();
    }
}

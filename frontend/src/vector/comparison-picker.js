/** Searchable single-choice field controls for the comparison axes and feature labels. */

/**
 * Keep the chosen label or X field distinct from its built-in default, including for arbitrary field names.
 */
export class ComparisonFieldPicker {
    /**
     * @param {Document} doc Owning application document.
     * @param {"x"|"label"} kind Which set of comparison controls to bind.
     * @param {string} defaultName Caption for the null field choice.
     * @param {(field:string|null)=>void} select Apply the chosen field.
     * @param {AbortSignal} signal Lifetime of the comparison.
     */
    constructor(doc, kind, defaultName, select, signal) {
        const element = name => doc.querySelector("#vector-time-series-" + kind + "-" + name);
        this.doc = doc;
        this.trigger = element("button");
        this.panel = element("picker");
        this.search = element("search");
        this.list = element("list");
        this.kind = kind;
        this.defaultName = defaultName;
        this.select = select;
        this.fields = [];
        this.value = null;
        this.radios = new Map();
        this.search.addEventListener("input", () => this.render(), {signal});
        this.panel.addEventListener("beforetoggle", event => {
            if (event.newState !== "open") return;
            this.search.value = "";
            this.render();
        }, {signal});
        this.panel.addEventListener("toggle", event => {
            if (event.newState === "open") this.search.focus({preventScroll:true});
        }, {signal});
    }

    /**
     * Set the available fields and current selection without moving keyboard focus.
     * @param {readonly {name:string}[]} fields Attribute names in display order.
     * @param {string|null} value Current attribute or the built-in choice.
     * @return {void}
     */
    update(fields, value) {
        this.value = value;
        if (this.fields !== fields) {
            this.fields = fields;
            this.render();
        } else {
            for (const [field, radio] of this.radios) radio.checked = field === value;
        }
    }

    /** Display options matching the search, retaining exact original field names. @return {void} */
    render() {
        const query = this.search.value.trim().toLocaleLowerCase();
        const rows = [];
        this.radios.clear();
        const options = [null, ...this.fields.map(field => field.name)];
        for (const field of options) {
            const caption = field ?? this.defaultName;
            if (!caption.toLocaleLowerCase().includes(query)) continue;
            const label = this.doc.createElement("label");
            const radio = this.doc.createElement("input");
            radio.type = "radio";
            radio.name = "comparison-" + this.kind;
            radio.value = field ?? "";
            radio.checked = this.value === field;
            this.radios.set(field, radio);
            radio.addEventListener("change", () => {
                this.panel.hidePopover();
                this.select(field);
                this.trigger.focus({preventScroll:true});
            });
            const name = this.doc.createElement("span");
            name.textContent = caption;
            label.append(radio, name);
            rows.push(label);
        }
        this.list.replaceChildren(...rows);
        if (!rows.length) this.list.textContent = "No matching fields.";
    }
}

/** Show the same selected-input map action before and after ecosystem fitting. */
export class HabitatInputMapPicker {
    /** Build a stable variable selector and accessible action status.
     * @param {Object} ui Element, field, options and button builders.
     * @param {string} id Unique form control identity.
     */
    constructor(ui, id) {
        this.ui = ui;
        this.root = ui.element("div", "", "models-vector");
        this.variable = ui.element("select");
        this.add = ui.button("Prepare and add to map", () => {
            if (this.input) void this.maps.add(this.input, this.bands[this.variable.value]);
        }, "models-action");
        this.status = ui.element("p", "", "models-help");
        this.status.setAttribute("role", "status");
        this.root.append(ui.field(id, "Input raster to add to the map", this.variable), this.add, this.status);
        this.variable.addEventListener("change", () => this.updateAction());
    }

    /** Present the eligible bands for the exact source descriptor.
     * @param {Object|null} settings Catalog selection, year, methods and optional saved digest.
     * @param {Record<string,string>} bands Scientific IDs and display names.
     * @param {Object} maps Input map submission and status callbacks.
     * @return {void}
     */
    render(settings, bands, maps) {
        Object.assign(this, {settings, bands, maps});
        const choices = Object.entries(bands).map(([value, label]) => ({value, label}));
        this.ui.options(this.variable, choices, this.variable.value in bands ? this.variable.value : choices[0]?.value);
        this.updateAction();
    }

    /** Bind the currently shown band and display its own request status.
     * @return {void}
     */
    updateAction() {
        this.input = this.settings && this.variable.value ? {...this.settings, band: this.variable.value} : null;
        const state = this.input && this.maps?.status(this.input);
        this.add.disabled = !this.maps || !this.input || Boolean(state?.busy || state?.onMap);
        this.add.textContent = state?.busy ? "Preparing input map…" : state?.onMap ? "On map" : "Prepare and add to map";
        this.status.textContent = state?.message || (!this.settings ? "Choose an analysis area to map its inputs." : "");
        this.status.hidden = !this.status.textContent;
    }
}

/** Map one prepared band using the fit area's independent input-map action. */
export class HabitatBandMapAction {
    /** Build a button and live status for the displayed band.
     * @param {Object} ui Element and button builders.
     */
    constructor(ui) {
        this.root = ui.element("div", "", "models-habitat-map-choice");
        this.add = ui.button("Add to map", () => {
            if (this.input) void this.maps.add(this.input, this.label);
        }, "models-action");
        this.status = ui.element("p", "", "models-help");
        this.status.setAttribute("role", "status");
        this.progress = ui.element("progress");
        this.progress.setAttribute("aria-label", "Input map preparation");
        this.root.append(this.add, this.progress, this.status);
    }

    /** Bind the displayed band and report its preparation or map status.
     * @param {Object|null} input Prepared band, year and analysis area, or null until an area is chosen.
     * @param {string} label Band name identifying this action.
     * @param {Object} maps Map submission and status callbacks.
     * @return {void}
     */
    showBand(input, label, maps) {
        Object.assign(this, {input, label, maps});
        const state = this.input && maps?.status(input);
        this.add.disabled = !maps || !input || Boolean(state?.busy || state?.onMap);
        this.add.textContent = state?.busy ? "Working…" : state?.onMap ? "On map" : "Add to map";
        this.add.setAttribute("aria-label", `${this.add.textContent} · ${label}`);
        this.progress.hidden = !state?.busy;
        if (state?.progress?.total > 0) {
            this.progress.max = state.progress.total;
            this.progress.value = state.progress.completed ?? 0;
        } else this.progress.removeAttribute("value");
        this.status.textContent = state?.message || (!input ? "Choose an analysis area to map its inputs." : "");
        this.status.hidden = !this.status.textContent;
    }
}

/** Choose among the input rasters recorded by a completed fit. */
export class HabitatInputMapPicker extends HabitatBandMapAction {
    /** Build the saved-run variable selector.
     * @param {Object} ui Element, field, options and button builders.
     * @param {string} id Unique select identity.
     * @param {string} caption Accessible variable label.
     */
    constructor(ui, id, caption) {
        super(ui);
        this.ui = ui;
        this.variable = ui.element("select");
        this.field = ui.field(id, caption, this.variable);
        this.name = ui.element("span");
        this.root.insertBefore(this.field, this.add);
        this.root.insertBefore(this.name, this.add);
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
        this.field.hidden = choices.length === 1;
        this.name.hidden = !this.field.hidden;
        this.name.textContent = this.field.hidden ? choices[0].label : "";
        this.updateAction();
    }

    /** Bind the currently shown band and display its own request status.
     * @return {void}
     */
    updateAction() {
        const band = this.variable.value;
        this.showBand(this.settings && band ? {...this.settings, band} : null, this.bands[band] ?? "input raster", this.maps);
    }
}

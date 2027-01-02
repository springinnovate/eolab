/** Choose regional Catalog inputs, prepared inputs or individual rasters for Habitat. */
import { regionalYears } from "./habitat-catalog.js";

import { HabitatBandMapAction } from "./habitat-input-map-picker.js";

/** Group source descriptions by scientific band so multi-source calculations appear once.
 * @param {import("../processing/api.js").HabitatDatasetSource[]} datasets Linked Earth Engine sources.
 * @return {{predictor:Object[],response:Object[]}} Selectable bands with all contributing source periods and links.
 */
export function habitatBandChoices(datasets) {
    const roles = {predictor: new Map(), response: new Map()};
    for (const dataset of datasets) {
        for (const role of dataset.roles) {
            for (const input of dataset.inputsByRole[role]) {
                const choices = roles[role];
                if (!choices.has(input.id)) choices.set(input.id, {id: input.id, label: input.variable,
                    categorical: input.categorical, sources: []});
                choices.get(input.id).sources.push({label: dataset.label, url: dataset.url, bands: input.bands, periods: input.periods});
            }
        }
    }
    return {predictor: [...roles.predictor.values()], response: [...roles.response.values()]};
}

/** Choose Habitat datasets or manual rasters while retaining focused controls. */
export class HabitatStackView {
    /** Group the configuration selector with its existing year and raster controls.
     * @param {Object} helpers Models presentation helpers.
     * @param {(state:Object,sources:Object[])=>Object} helpers.captureStack Capture and validate the model stack.
     * @param {(tag:string,text?:string,className?:string)=>HTMLElement} helpers.element Create a text-only element.
     * @param {(id:string,caption:string,input:HTMLElement)=>HTMLLabelElement} helpers.field Create a labelled field.
     * @param {(label:string,action:()=>void,className?:string)=>HTMLButtonElement} helpers.button Create a button.
     * @param {(select:HTMLSelectElement,choices:Object[],selected:string)=>void} helpers.options Update select choices.
     * @param {Object[]} helpers.methods Available raster resampling options.
     * @param {Document} helpers.document Owning document, used to preserve focused edits.
     * @param {(host:HTMLElement,id:string,input:Object,onChange:(raster:Object|null)=>void,onResampling:(method:string)=>void)=>Object} helpers.buildRasterInput Build the ordinary raster chooser with row-specific source and method callbacks.
     * @param {(controls:Object,input:Object,value:Object,state:Object)=>boolean} helpers.renderRasterInput Update that chooser using current source availability.
     * @param {{onInput:(name:string,change:Object)=>void,onRefreshHabitat:(name:string)=>void}} handlers Input edits and retries for configuration choices.
     * @param {string} name Recipe input name for this stack.
     * @param {{label:string}} input Declared stack input.
     */
    constructor({element, field, button, options, document, buildRasterInput, renderRasterInput, captureStack, methods}, handlers, name, input) {
        Object.assign(this, {element, field, button, options, document, buildRasterInput, renderRasterInput, captureStack, handlers, methods});
        this.inputName = name;
        this.predictors = []; this.responses = []; this.nextRowId = 0; this.categoricalRow = null;
        this.root = element("section", "", "models-vector");
        this.root.setAttribute("aria-label", input.label);
        this.source = element("select");
        this.source.addEventListener("change", () => {
            const change = {kind: this.source.value};
            if (change.kind === "manual") for (const role of ["predictors", "responses"]) {
                if (!this.value[role].length) change[role] = [{name: role === "predictors" ? "predictor_1" : "response_1",
                    raster: null, resampling: "nearest"}];
            }
            if (change.kind === "catalog") for (const role of ["predictors", "responses"]) {
                const rows = this.value[role], first = role === "predictors" ? "predictor_1" : "response_1";
                if (rows.length === 1 && !rows[0].raster && rows[0].name === first && !rows[0].weight &&
                    rows[0].resampling === "nearest" && first !== this.value.categoricalPredictor) change[role] = [];
            }
            handlers.onInput(name, change);
        });
        const attribution = element("p", "", "models-help");
        const modelLink = element("a", "NHI Terrestrial Integrity Modeling");
        modelLink.href = "https://github.com/springinnovate/nhi-terrestrial-integrity-modeling";
        modelLink.target = "_blank"; modelLink.rel = "noopener noreferrer";
        attribution.append(element("span", "Based on "), modelLink);
        this.configurationGroup = element("fieldset", "", "models-input-configuration");
        this.configurationGroup.setAttribute("aria-label", "Input data");
        this.year = element("select");
        this.year.addEventListener("change", () => handlers.onInput(name, {year: Number(this.year.value)}));
        this.automatic = element("fieldset", "", "models-vector");
        this.automatic.setAttribute("aria-label", "Earth Engine inputs");
        this.automatic.append(field(`models-${name}-year`, "Assessment year", this.year));
        const manageInputs = element("a", "Manage prepared inputs");
        manageInputs.href = "/admin-eolab/habitat";
        manageInputs.target = "_blank"; manageInputs.rel = "noopener noreferrer";
        const administration = element("p", "", "models-help");
        administration.append(manageInputs, element("span", " (administrator password required)"));
        this.automatic.append(element("p", "The map and model use the same prepared rasters with nearest-neighbor resampling.", "models-help"), administration);
        this.bandChoices = element("div", "", "models-habitat-datasets");
        this.bandGroups = {};
        const weightHelp = "A weight of 1 gives a continuous predictor its usual importance in predictor distance. A weight of 2 doubles its difference after scaling to reference standard deviations. Categories match exactly.";
        for (const [role, title, fieldName] of [["predictor", "Predictor bands", "predictorBands"],
            ["response", "Observed response bands", "responseBands"]]) {
            const root = element("details", "", "models-details"), summary = element("summary", title), list = element("ul");
            root.open = false;
            root.append(summary);
            if (role === "predictor") root.append(element("p", weightHelp, "models-help"));
            root.append(list); this.bandChoices.append(root);
            this.bandGroups[role] = {root, summary, list, title, fieldName, controls: new Map()};
        }
        this.automatic.append(this.bandChoices);
        this.acquisitionStatus = element("p", "", "models-help"); this.acquisitionStatus.setAttribute("role", "status");
        this.retry = button("Reload years", () => handlers.onRefreshHabitat(name), "models-action");
        this.automatic.append(this.acquisitionStatus, this.retry);
        this.regional = element("fieldset", "", "models-vector");
        this.regional.setAttribute("aria-label", "Regional Catalog rasters");
        this.regionalYear = element("select");
        this.regionalYear.addEventListener("change", () => handlers.onInput(name, {regionalYear: Number(this.regionalYear.value)}));
        this.regionalStatus = element("p", "", "models-help");
        this.regionalStatus.setAttribute("role", "status");
        this.regional.append(field(`models-${name}-catalog-year`, "Assessment year", this.regionalYear),
            element("p", "Changing the year resets regional choices. The model uses a 500 m grid. Canopy height is a single map and the fire summaries span 2012–2026.", "models-help"),
            this.regionalStatus, button("Reload Catalog rasters", () => handlers.onRefreshHabitat(name), "models-action"));
        this.regionalGroups = {};
        const choices = element("div", "", "models-habitat-datasets");
        for (const [role, title] of [["predictors", "Environmental predictors"], ["responses", "Observed responses"]]) {
            const root = element("details", "", "models-details"), summary = element("summary", title), list = element("ul");
            root.append(summary);
            if (role === "predictors") root.append(element("p", weightHelp, "models-help"));
            root.append(list);
            choices.append(root);
            this.regionalGroups[role] = {summary, title, list, controls: new Map()};
        }
        this.regional.append(choices, element("p", "To include climate, terrain or soil, add Catalog rasters to Map layers and choose them below. The 2015–2019 prepared layers cover only parts of some areas. Check their coverage before use.", "models-help"));
        this.manual = element("fieldset", "", "models-vector");
        this.manual.setAttribute("aria-label", "Custom raster layers");
        this.configurationGroup.append(field(`models-${name}-source`, "Input data", this.source), this.regional, this.automatic, this.manual);
        this.root.append(attribution, this.configurationGroup);
        this.help = element("p", "Predictors describe environmental conditions. Observed responses are the ecosystem measurements to compare with the model's expectations. Rasters added here use their first band.", "models-help");
        this.help.id = `models-${name}-help`;
        this.manual.append(this.help);
        this.groups = {};
        for (const [role, title, addLabel] of [
            ["predictors", "Predictor rasters", "Add predictor"],
            ["responses", "Observed response rasters", "Add observed response"],
        ]) {
            const group = element("fieldset", "", "models-vector");
            const rows = element("div", "", "models-vector");
            const add = button(addLabel, () => this.addRow(role), "models-action");
            group.append(element("legend", title));
            if (role === "predictors") group.append(element("p", weightHelp, "models-help"));
            group.append(rows, add);
            this.groups[role] = {root: group, rows, add};
            this.manual.append(group);
        }
        this.addPredictor = this.groups.predictors.add; this.addResponse = this.groups.responses.add;
        this.categorical = element("select");
        this.categorical.addEventListener("change", () => {
            this.categoricalRow = this.categorical.value ? this.predictors.find(row => this.value.predictors[row.index].name === this.categorical.value) : null;
            handlers.onInput(name, {categoricalPredictor: this.categorical.value});
        });
        const categoryHelp = element("p", "If a raster contains categories such as landform classes, choose it here. All other predictors are treated as continuous measurements. Nearest neighbor and mode preserve category values; interpolation can create intermediate values.", "models-help");
        categoryHelp.id = `models-${name}-categorical-help`;
        this.categorical.setAttribute("aria-describedby", categoryHelp.id);
        this.status = element("p", "", "models-error"); this.status.setAttribute("role", "status");
        this.manual.append(field(`models-${name}-categorical`, "Categorical predictor (optional)", this.categorical), categoryHelp);
        this.configurationGroup.append(this.status);
    }

    /** Build a positive numeric weight editor that preserves in-progress decimal input.
     * @param {HTMLElement} root Row receiving the editor.
     * @param {string} id Unique control ID.
     * @param {(value:string)=>void} edit Save the edited text in the draft.
     * @return {HTMLInputElement} The labeled input.
     */
    buildWeight(root, id, edit) {
        const weight = this.element("input");
        weight.type = "number"; weight.step = "any"; weight.min = "0"; weight.required = true;
        weight.addEventListener("input", () => edit(weight.value));
        root.append(this.field(id, "Predictor distance weight", weight));
        return weight;
    }

    /** Build one calculation checkbox and independent map action for a prepared band.
     * @param {"predictor"|"response"} role Band role.
     * @param {Object} band Scientific band with contributing sources.
     * @return {Object} Stable controls for this band.
     */
    buildBandChoice(role, band) {
        const root = this.element("li"), label = this.element("label", "", "models-habitat-dataset-choice");
        const checkbox = this.element("input"); checkbox.type = "checkbox";
        label.append(checkbox, this.element("span", band.label));
        const id = `models-${this.inputName}-${role}-${band.id}`;
        const details = this.element("div", "", "models-habitat-dataset-details");
        details.id = id + "-details";
        checkbox.setAttribute("aria-describedby", details.id);
        root.append(label, details);
        const periods = band.sources.map(source => {
            const link = this.element("a", source.label);
            link.href = source.url; link.target = "_blank"; link.rel = "noopener noreferrer";
            const line = this.element("div"), period = this.element("span");
            line.append(link, period); details.append(line);
            return period;
        });
        const weight = role === "predictor" && !band.categorical ? this.buildWeight(root, id + "-weight",
            value => this.handlers.onInput(this.inputName, {predictorWeights: {...this.value.predictorWeights, [band.id]: value}})) : null;
        if (weight) weight.setAttribute("aria-label", `Predictor distance weight for ${band.label}`);
        const map = new HabitatBandMapAction(this);
        root.append(map.root);
        checkbox.addEventListener("change", () => {
            const {fieldName} = this.bandGroups[role];
            const selected = this.value[fieldName];
            this.handlers.onInput(this.inputName, {[fieldName]: checkbox.checked ? [...selected, band.id] : selected.filter(id => id !== band.id)});
        });
        return {root, checkbox, details, periods, weight, map};
    }

    /** Update the selected bands, source periods, weights and map actions for this year.
     * @param {{predictor:Object[],response:Object[]}} choices Available bands by scientific role.
     * @return {void}
     */
    renderBandChoices(choices) {
        for (const [role, group] of Object.entries(this.bandGroups)) {
            const bands = choices[role], selected = this.value[group.fieldName];
            for (const [id, controls] of group.controls) {
                if (!bands.some(band => band.id === id)) { controls.root.remove(); group.controls.delete(id); }
            }
            for (const band of bands) {
                let controls = group.controls.get(band.id);
                if (!controls) {
                    controls = this.buildBandChoice(role, band);
                    group.controls.set(band.id, controls); group.list.append(controls.root);
                }
                band.sources.forEach((source, index) => {
                    controls.periods[index].textContent = ` · ${source.periods[this.value.year]} · ${source.bands.join(", ")}`;
                });
                controls.checkbox.checked = selected.includes(band.id);
                if (controls.weight) {
                    controls.weight.disabled = !controls.checkbox.checked;
                    if (this.document.activeElement !== controls.weight) controls.weight.value = String(this.value.predictorWeights[band.id] ?? 1);
                }
                controls.map.showBand(this.mapSettings && {...this.mapSettings, band: band.id}, band.label, this.mapActions);
            }
            group.summary.textContent = `${group.title} · ${selected.length} selected`;
        }
    }

    /** Keep the year, permission messages and separate seasons visible through edits.
     * @return {void}
     */
    renderRegional() {
        const {regionalYear, regionalRows, regionalLoading} = this.value;
        this.options(this.regionalYear, regionalYears.map(year => ({value: String(year),
            label: year === 2026 ? "2026 (partial)" : String(year)})), String(regionalYear));
        const rows = regionalRows ?? [];
        const unavailable = rows.filter(row => row.problem).length;
        this.regionalStatus.textContent = [
            regionalYear === 2026 ? "2026 is incomplete. The last observation varies by product." : "",
            regionalYear < 2021 ? "No annual evapotranspiration rate is available for this year. Choose a suitable predictor." :
                "The starting selection uses mean evapotranspiration alone to predict peak and median NDVI, EVI and NIRv. Review the predictors before interpreting scores.",
            unavailable ? `${unavailable} unavailable. Open the lists to review the affected bands.` : "",
        ].filter(Boolean).join(" ");
        this.regionalStatus.hidden = !this.regionalStatus.textContent;
        for (const [role, group] of Object.entries(this.regionalGroups)) {
            const variables = rows.filter(row => row.role === role);
            for (const [name, controls] of group.controls) {
                if (!variables.some(row => row.name === name)) { controls.root.remove(); group.controls.delete(name); }
            }
            for (const row of variables) {
                let controls = group.controls.get(row.name);
                if (!controls) {
                    controls = this.buildRegionalChoice(row);
                    group.controls.set(row.name, controls);
                    group.list.append(controls.root);
                }
                controls.title.textContent = row.label;
                controls.detail.textContent = row.details;
                controls.checkbox.checked = row.selected;
                controls.checkbox.disabled = regionalLoading || Boolean(row.problem && !row.selected);
                if (controls.weight) {
                    controls.weight.setAttribute("aria-label", `Predictor distance weight for ${row.label}`);
                    controls.weight.disabled = regionalLoading || !row.selected || Boolean(row.problem);
                    if (this.document.activeElement !== controls.weight) controls.weight.value = String(row.weight);
                }
                this.options(controls.method, this.methods, row.resampling);
                controls.method.parentElement.hidden = controls.method.disabled = !row.selected || Boolean(row.problem) || regionalLoading;
                controls.method.setAttribute("aria-label", `Resampling for ${row.label}`);
            }
            group.summary.textContent = `${group.title} · ${variables.filter(row => row.selected).length} selected`;
        }
    }

    /** Build a stable control for a specific source variable and growing season.
     * @param {Object} row Regional variable and role.
     * @return {Object} Controls updated in place on year changes and weight edits.
     */
    buildRegionalChoice({name, role}) {
        const root = this.element("li"), label = this.element("label", "", "models-habitat-dataset-choice");
        const checkbox = this.element("input"), title = this.element("span");
        checkbox.type = "checkbox";
        label.append(checkbox, title);
        const id = `models-${this.inputName}-catalog-${name}`;
        const detail = this.element("div", "", "models-habitat-dataset-details");
        detail.id = id + "-details";
        checkbox.setAttribute("aria-describedby", detail.id);
        root.append(label, detail);
        /** Edit the current year's row, preserving focus and other selections.
         * @param {{selected?:boolean,weight?:string,resampling?:string}} change Edited variable fields.
         * @return {void}
         */
        const edit = change => this.handlers.onInput(this.inputName, {regionalRows:
            this.value.regionalRows.map(row => row.name === name ? {...row, ...change} : row)});
        checkbox.addEventListener("change", () => edit({selected: checkbox.checked}));
        const weight = role === "predictors" ? this.buildWeight(root, id + "-weight", value => edit({weight: value})) : null;
        const method = this.element("select");
        root.append(this.field(id + "-method", "Resampling", method));
        method.addEventListener("change", () => edit({resampling: method.value}));
        return {root, title, detail, checkbox, weight, method};
    }

    /** Add one explicitly named row without changing the existing choices.
     * @param {"predictors"|"responses"} role Scientific role receiving another raster.
     * @return {void}
     */
    addRow(role) {
        const prefix = role === "predictors" ? "predictor" : "response";
        const names = new Set([...this.value.predictors, ...this.value.responses].map(row => row.name.trim()));
        let number = this.value[role].length + 1;
        while (names.has(`${prefix}_${number}`)) number += 1;
        this.handlers.onInput(this.inputName, {[role]: [...this.value[role], {name: `${prefix}_${number}`, raster: null, resampling: "nearest"}]});
        this[role].at(-1).name.focus();
    }

    /** Replace one row and follow a renamed categorical predictor.
     * @param {"predictors"|"responses"} role Scientific role being edited.
     * @param {Object} controls Stable controls identifying the edited row.
     * @param {{name?:string,raster?:Object|null,resampling?:string,weight?:string,band?:number}} change New variable name, raster or preparation method.
     * @return {void}
     */
    editRow(role, controls, change) {
        const rows = this.value[role].map((row, index) => index === controls.index ? {...row, ...change} : row);
        const edit = {[role]: rows};
        if (role === "predictors" && controls === this.categoricalRow && change.name !== undefined) edit.categoricalPredictor = change.name;
        this.handlers.onInput(this.inputName, edit);
    }

    /** Remove only the chosen row, preserving other controls and their selections.
     * @param {"predictors"|"responses"} role Scientific role containing the row.
     * @param {Object} controls Stable controls for the removed row.
     * @return {void}
     */
    removeRow(role, controls) {
        const index = controls.index;
        const edit = {[role]: this.value[role].filter((_, position) => position !== index)};
        if (controls === this.categoricalRow) { this.categoricalRow = null; edit.categoricalPredictor = ""; }
        this[role].splice(index, 1); controls.root.remove();
        this.handlers.onInput(this.inputName, edit);
        (this[role][Math.min(index, this[role].length - 1)]?.name ?? this.groups[role].add).focus();
    }

    /** Build a stable row with the shared raster chooser and an editable variable name.
     * @param {"predictors"|"responses"} role Scientific role for the new controls.
     * @return {Object} Row controls; index is updated when earlier rows are removed.
     */
    buildRow(role) {
        const root = this.element("fieldset", "", "models-vector");
        const legend = this.element("legend"); root.append(legend);
        const name = this.element("input"); name.type = "text"; name.required = true; name.spellcheck = false;
        name.setAttribute("aria-describedby", this.help.id);
        const id = `${this.inputName}-${role}-${++this.nextRowId}`;
        root.append(this.field(`models-${id}-name`, "Variable name", name));
        const definition = {type: "raster", label: role === "predictors" ? "Predictor raster" : "Observed response raster"};
        const controls = {root, legend, name, definition, index: this[role].length};
        if (role === "predictors") controls.weight = this.buildWeight(root, id + "-weight",
            weight => this.editRow(role, controls, {weight}));
        const raster = this.buildRasterInput(root, id, definition, value => this.editRow(role, controls, {raster: value, band: 1}),
            resampling => this.editRow(role, controls, {resampling}));
        controls.raster = raster; controls.source = raster.source; controls.resampling = raster.resampling;
        name.addEventListener("input", () => this.editRow(role, controls, {name: name.value}));
        controls.remove = this.button(role === "predictors" ? "Remove predictor" : "Remove response", () => this.removeRow(role, controls), "models-action");
        root.append(controls.remove); this.groups[role].rows.append(root);
        return controls;
    }

    /** Refresh choices and guidance without replacing rows during typing.
     * @param {Object} draft Model setup containing the named stack and shared sources.
     * @param {Object} state Controller snapshot used by the ordinary raster chooser.
     * @return {boolean} Whether the stack can be captured for submission.
     */
    render(draft, state) {
        this.value = draft.inputs[this.inputName];
        const automatic = this.value.kind === "earthEngine", configuration = this.value.configuration;
        const regional = this.value.kind === "catalog";
        this.options(this.source, [...(this.value.supportsRegional || regional ? [{value: "catalog", label: "Regional Catalog rasters"}] : []),
            {value: "earthEngine", label: "Prepared Earth Engine rasters"}, {value: "manual", label: "Choose raster layers"}], this.value.kind);
        this.regional.hidden = this.regional.disabled = !regional;
        if (regional) this.renderRegional();
        this.manual.hidden = this.manual.disabled = automatic;
        this.automatic.hidden = this.automatic.disabled = !automatic;
        this.bandChoices.hidden = !configuration;
        if (automatic && configuration) {
            const setup = draft.setupState;
            this.mapSettings = setup.selectedSelection ? {selection: setup.selectedSelection, year: this.value.year,
                interpolation: {},
                grid: draft.model.steps.find(step => step.inputs.stack?.input === this.inputName).inputs.settings.value.output_grid} : null;
            this.mapActions = state.setupInputMaps;
            this.renderBandChoices(configuration.bands);
        }
        this.year.required = automatic;
        this.options(this.year, configuration ? Array.from({length: configuration.maximumYear - configuration.minimumYear + 1},
            (_, index) => ({value: String(configuration.minimumYear + index), label: String(configuration.minimumYear + index)})) :
            [{value: "", label: "Loading years…"}], String(this.value.year ?? ""));
        this.acquisitionStatus.textContent = this.value.loading ? "" : this.value.error;
        this.acquisitionStatus.hidden = !this.acquisitionStatus.textContent;
        this.retry.hidden = !this.value.error; this.retry.disabled = this.value.loading;
        for (const role of ["predictors", "responses"]) {
            while (this[role].length < this.value[role].length) this[role].push(this.buildRow(role));
            while (this[role].length > this.value[role].length) this[role].pop().root.remove();
            this[role].forEach((controls, index) => {
                controls.index = index;
                const row = this.value[role][index];
                const label = `${role === "predictors" ? "Predictor" : "Observed response"} ${index + 1}`;
                controls.legend.textContent = label;
                controls.remove.setAttribute("aria-label", `Remove ${label.toLowerCase()}`);
                if (this.document.activeElement !== controls.name) controls.name.value = row.name;
                if (controls.weight) {
                    controls.weight.parentElement.hidden = controls.weight.disabled = Boolean(row.name.trim()) && row.name === this.value.categoricalPredictor;
                    if (this.document.activeElement !== controls.weight) controls.weight.value = String(row.weight ?? 1);
                }
                this.renderRasterInput(controls.raster, controls.definition, {raster: row.raster, resampling: row.resampling,
                    copiedFromRun: false}, state);
            });
        }
        if (this.value.categoricalPredictor && this.value.predictors[this.categoricalRow?.index]?.name !== this.value.categoricalPredictor) {
            this.categoricalRow = this.predictors.find(row => this.value.predictors[row.index].name === this.value.categoricalPredictor) ?? null;
        } else if (!this.value.categoricalPredictor && this.categoricalRow && this.value.predictors[this.categoricalRow.index]?.name !== "") {
            this.categoricalRow = null;
        }
        this.options(this.categorical, [{value: "", label: "None (all predictors are continuous)"},
            ...this.value.predictors.filter(row => row.name.trim()).map(row => ({value: row.name, label: row.name}))], this.value.categoricalPredictor);
        let error = "";
        try { this.captureStack(this.value, draft.sources); } catch (problem) { error = problem.message; }
        this.status.textContent = error; this.status.hidden = !error;
        return !error;
    }
}

/** Edit the calculator's named raster bindings, formula and output grid. */
import { describeRasterSource } from "../raster-source-api.js";
import { getNumberedRasterLabels } from "../raster-choice-labels.js";
import { captureModelRaster, modelSourceKey, rasterChoiceLabel } from "./raster-input.js";

const RESAMPLING = [
    {value: "nearest", label: "Nearest"}, {value: "bilinear", label: "Bilinear"},
    {value: "mode", label: "Mode"}, {value: "min", label: "Minimum"},
    {value: "max", label: "Maximum"}, {value: "mean", label: "Mean"},
];
// A restored map calculation can also contain a pyramid sample.
const RESAMPLING_WITH_OVERVIEW = [...RESAMPLING, {value: "overview", label: "Raster pyramid"}];
const CELL_FUNCTIONS = {
    min: "Smaller of two values",
    max: "Larger of two values",
    sum_available: "Sum of terms with data",
};
const AREA_FUNCTIONS = {
    area_min: "Minimum", area_max: "Maximum", area_mean: "Mean",
    area_stdev: "Population standard deviation", area_sum: "Sum", area_count: "Valid cell count, including zeros",
};
const FUNCTIONS = new Set([...Object.keys(CELL_FUNCTIONS), ...Object.keys(AREA_FUNCTIONS)]);
const OPERATORS = {
    "+": "Add", "-": "Subtract", "*": "Multiply", "/": "Divide", "^": "Raise to a power",
    "<": "Less than", "<=": "Less than or equal to", ">": "Greater than", ">=": "Greater than or equal to",
};
const EPSG = /^EPSG:[1-9][0-9]{0,8}$/;
const CUSTOM_GRID = "custom-grid";

/** @typedef {{alias:string, key:string, resampling:string}} FormulaLayer */
/** @typedef {{rasters?:Object[], rasterCopies?:Map<string,Object[]>}} FormulaContext */
/** @typedef {{sources:Object[], layers:FormulaLayer[], nextAlias:number, expression:string,
 *   grid:string, crs:string, cellWidth:string, cellHeight:string}} RasterFormulaDraft */

/** Create one editable raster binding with the default resampling.
 * @param {string} alias Stable variable name.
 * @param {string} [key] Selected source identity.
 * @return {FormulaLayer} Draft raster row.
 */
function newLayer(alias, key = "") { return {alias, key, resampling: "nearest"}; }

/** Name a single layer by its map label and multiple copies by their shared dataset.
 * Keep every copy searchable, even when hidden. Number equal display names by source identity.
 * @param {FormulaContext} context Eligible sources and current map copies from Data tools.
 * @return {Object[]} Calculator choices with their copy names and visible counts.
 * @throws {TypeError} If a raster identity is invalid.
 */
function calculatorSources(context) {
    const sources = new Map();
    for (const source of context.rasters ?? []) {
        const key = modelSourceKey(source);
        const copies = context.rasterCopies?.get(key) ?? [source];
        const mapNames = copies.map(copy => copy.label).sort();
        const label = copies.length > 1 && source.sourceName ? source.sourceName : mapNames[0];
        const visibleCount = copies.filter(copy => copy.visible).length;
        sources.set(key, {...source, label, mapNames, visibleCount, visible: visibleCount > 0});
    }
    for (const [key, label] of getNumberedRasterLabels(sources)) sources.get(key).label = label;
    return [...sources.values()];
}

/** Describe visibility without making a hidden source unavailable for calculation.
 * @param {Object} source Calculator choice with current copy names and visible count.
 * @return {string} Copy counts, a hidden-layer warning or an empty string for one visible layer.
 */
function mapVisibility(source) {
    return source.mapNames.length > 1 ? source.mapNames.length + " on map · " + source.visibleCount + " visible" :
        source.visible === false ? "Hidden on map" : "";
}

/** Create a formula draft with one row and the current raster choices.
 * @param {Object} definition Recipe input declaration.
 * @param {FormulaContext} context Current original raster and completed-run choices.
 * @return {RasterFormulaDraft} Editable calculator settings.
 * @throws {TypeError} If a raster identity is invalid.
 */
function createDraft(definition, context) {
    const sources = calculatorSources(context);
    const initial = sources.length === 1 && sources[0].available !== false ? modelSourceKey(sources[0]) : "";
    return {sources, layers: [newLayer("a", initial)], nextAlias: 2, expression: "a",
        grid: "a", crs: "EPSG:4326", cellWidth: "", cellHeight: ""};
}

/** Replace available source choices while retaining formula aliases and choices.
 * @param {RasterFormulaDraft} state Current draft.
 * @param {Object} definition Recipe input declaration.
 * @param {FormulaContext} context Updated raster choices.
 * @return {void}
 * @throws {TypeError} If a raster identity is invalid.
 */
function refreshDraft(state, definition, context) {
    state.sources = calculatorSources(context);
}

/** Return sources bound to formula rows for completed-run status observation.
 * @param {RasterFormulaDraft} state Current calculator settings.
 * @return {Object[]} Selected source metadata from the current choices.
 */
function getRasterSources(state) {
    const selected = new Set(state.layers.map(layer => layer.key));
    return state.sources.filter(source => selected.has(modelSourceKey(source)));
}

/** Identify the first field to correct without parsing the text of a validation message. */
class FormulaProblem extends Error {
    /** @param {string} field Editor control name.
     * @param {string} message Correction to display beside the control.
     * @param {string} [alias] Bound row for a raster choice.
     */
    constructor(field, message, alias) {
        super(message);
        this.field = field;
        this.alias = alias;
    }
}

/** Catch unfinished edits and unbound names. Processing parses the expression and checks function semantics.
 * @param {string} expression Trimmed formula text.
 * @param {Set<string>} aliases Names still bound in this draft.
 * @return {void}
 * @throws {FormulaProblem} If the formula needs another value, delimiter or raster.
 */
function checkFormula(expression, aliases) {
    const tokens = expression.matchAll(/(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?|([a-zA-Z][a-zA-Z0-9_]*)(\s*\()?/g);
    const names = [...tokens].flatMap(match => match[1] && !(match[2] && FUNCTIONS.has(match[1])) ? [match[1]] : []);
    if (!names.length) throw new FormulaProblem("formula", "Use at least one raster variable in the formula.");
    const unknown = names.find(name => !aliases.has(name));
    if (unknown) throw new FormulaProblem("formula", "The formula uses an unknown variable, " + unknown + ". Use " + [...aliases].join(", ") + ".");
    let depth = 0;
    for (const token of expression) {
        if (token === "(") depth++;
        if (token === ")") depth--;
        if (depth < 0) throw new FormulaProblem("formula", "Remove the extra closing parenthesis.");
    }
    if (depth) throw new FormulaProblem("formula", "Close the open parentheses in the formula.");
    if (/[+\-*/^<>=,(]\s*(?:$|[,)])/.test(expression))
        throw new FormulaProblem("formula", "Complete the formula with a value or raster variable.");
}

/** Capture path-free inputs and validate the fields needed to submit the formula.
 * @param {RasterFormulaDraft} state Current calculator settings.
 * @return {Object} Raster formula input for the existing model-run endpoint.
 * @throws {Error} If a layer, variable or output grid is incomplete.
 */
function captureDraft(state) {
    const sources = new Map(state.sources.map(source => [modelSourceKey(source), source]));
    const layers = state.layers.map(({alias, key, resampling}) => {
        if (!key) throw new FormulaProblem("source", sources.size ? "Choose a raster for " + alias + "." :
            "Add a raster to Map layers, then choose it here.", alias);
        const raster = sources.get(key);
        if (!raster) throw new FormulaProblem("source", "Raster " + alias + " is unavailable. Choose another layer.", alias);
        try { return {alias, source: captureModelRaster(raster, state.sources), resampling}; }
        catch (error) { throw new FormulaProblem("source", error.message, alias); }
    });
    const aliases = new Set(layers.map(row => row.alias));
    const expression = state.expression.trim();
    checkFormula(expression, aliases);
    let grid;
    if (state.grid === CUSTOM_GRID) {
        const crs = state.crs.trim().toUpperCase();
        const pixelSize = [Number(state.cellWidth), Number(state.cellHeight)];
        if (!EPSG.test(crs)) throw new FormulaProblem("crs", "Enter an EPSG code such as EPSG:4326.");
        const invalid = pixelSize.findIndex(size => !Number.isFinite(size) || size <= 0);
        if (invalid !== -1) throw new FormulaProblem(invalid ? "cellHeight" : "cellWidth",
            invalid ? "Enter a positive cell height." : "Enter a positive cell width.");
        grid = {kind: "custom", crs, pixelSize};
    } else {
        if (!aliases.has(state.grid)) throw new FormulaProblem("grid", "Choose an input raster or a custom grid.");
        grid = {kind: "match", alias: state.grid};
    }
    return {layers, expression, grid};
}

/** Restore the exact raster, formula and grid bindings from a completed model run.
 * @param {RasterFormulaDraft} state New calculator draft.
 * @param {Object} saved Previously captured calculator inputs.
 * @return {void}
 */
function restoreDraft(state, saved) {
    state.layers = saved.layers.map(({alias, source, resampling}) => ({alias, key: modelSourceKey(source), resampling}));
    state.nextAlias = 1 + Math.max(0, ...state.layers.map(({alias}) =>
        /^[a-z]$/.test(alias) ? alias.charCodeAt(0) - 96 : /^r[0-9]{1,8}$/.test(alias) ? Number(alias.slice(1)) : 0));
    state.expression = saved.expression;
    state.grid = saved.grid.kind === "match" ? saved.grid.alias : CUSTOM_GRID;
    if (saved.grid.kind === "custom") {
        state.crs = saved.grid.crs;
        [state.cellWidth, state.cellHeight] = saved.grid.pixelSize.map(String);
    }
}

/** Describe the captured formula and resampling choices beside completed results.
 * @param {Object} value Captured calculator settings.
 * @param {Object} _definition Installed raster formula input.
 * @param {{describeRaster:(source:Object)=>string,multiline?:boolean}} formatters Source labels and whether to put each alias on its own line.
 * @return {string} Readable formula, grid and per-layer settings.
 */
function describeFormula(value, _definition, {describeRaster, multiline}) {
    const grid = value.grid.kind === "match" ? "Match the grid of " + value.grid.alias :
        [value.grid.crs, value.grid.pixelSize.join(" × ")].join(" · ");
    const methods = value.layers.map(layer =>
        layer.alias + " = " + describeRaster(layer.source) + " (" + RESAMPLING_WITH_OVERVIEW.find(option => option.value === layer.resampling).label + ")");
    if (multiline) return [value.expression, grid, ...methods].join("\n");
    return [value.expression, grid, methods.join(", ")].join(" · ");
}

/** Create controls whose row elements and aliases survive edits to the formula. */
class RasterFormulaView {
    /** Build the repeatable raster inputs, formula editor and grid controls.
     * @param {Object} ui Owning Data tools element builders.
     * @param {{onInput:(name:string,change:Object)=>void}} callbacks Draft edit actions.
     * @param {string} name Declared recipe input name.
     * @param {{label:string}} definition Input label from the recipe.
     */
    constructor(ui, callbacks, name, definition) {
        this.ui = ui; this.name = name;
        this.change = change => callbacks.onInput(name, change);
        this.rows = new Map(); this.metadata = new Map();
        this.root = ui.element("div", "", "models-formula");
        const heading = ui.element("div", "", "models-formula-heading");
        const title = ui.element("strong", definition.label);
        title.id = "models-" + name + "-heading";
        this.layers = ui.element("div", "", "models-formula-layers");
        this.layers.setAttribute("role", "group");
        this.layers.setAttribute("aria-labelledby", title.id);
        this.add = this.button("Add raster", () => this.addLayer());
        this.find = this.button("Find rasters", () => this.togglePicker());
        this.find.setAttribute("aria-expanded", "false");
        this.picker = this.buildPicker();
        heading.append(title, this.find, this.add);
        const columns = ui.element("div", "", "models-formula-columns");
        columns.setAttribute("aria-hidden", "true");
        columns.append(ui.element("span", "Insert"), ui.element("span", "Raster"), ui.element("span", "Resampling"));
        this.layers.append(columns);
        this.formula = ui.element("textarea"); this.formula.rows = 2; this.formula.maxLength = 4096; this.formula.spellcheck = false;
        this.formula.addEventListener("input", () => this.change({expression: this.formula.value}));
        this.editor = ui.element("div", "", "models-formula-editor");
        const operators = ui.element("div", "", "models-formula-insert");
        operators.setAttribute("role", "group");
        operators.setAttribute("aria-label", "Insert an operator");
        for (const [symbol, label] of Object.entries(OPERATORS)) {
            const button = this.button(symbol, () => this.insert(" " + symbol + " "));
            button.setAttribute("aria-label", label);
            button.title = label;
            operators.append(button);
        }
        const parentheses = this.button("( )", () => this.insert("(", ")"));
        parentheses.title = "Group in parentheses";
        parentheses.setAttribute("aria-label", parentheses.title);
        operators.append(parentheses);
        this.editor.append(ui.field("models-" + name + "-expression", "Formula", this.formula),
            operators, this.buildFunctions());
        this.output = ui.element("div", "", "models-formula-output");
        this.grid = ui.element("select");
        this.grid.addEventListener("change", () => this.change({grid: this.grid.value}));
        this.custom = ui.element("div", "", "models-formula-grid");
        this.crs = ui.element("input"); this.crs.type = "text";
        this.cellWidth = ui.element("input"); this.cellHeight = ui.element("input");
        for (const control of [this.cellWidth, this.cellHeight]) {
            control.type = "number"; control.min = "0"; control.step = "any";
        }
        for (const [key, label] of [["crs", "Projection (EPSG code)"], ["cellWidth", "Cell width"], ["cellHeight", "Cell height"]]) {
            const control = this[key];
            control.addEventListener("input", () => this.change({[key]: control.value}));
            this.custom.append(ui.field("models-" + name + "-" + key, label, control));
        }
        this.gridInfo = ui.element("p", "", "models-help");
        this.gridInfo.id = "models-" + name + "-grid-info";
        for (const control of [this.cellWidth, this.cellHeight]) control.setAttribute("aria-describedby", this.gridInfo.id);
        const gridLabel = ui.element("label", "Output grid");
        gridLabel.htmlFor = this.grid.id = "models-" + name + "-grid";
        this.gridChoice = this.wrappingChoice(this.grid);
        this.output.append(gridLabel, this.gridChoice.root, this.custom, this.gridInfo);
        this.status = ui.element("p", "", "models-formula-error");
        this.status.id = "models-" + name + "-error";
        this.status.setAttribute("role", "status");
        this.access = ui.analysisControls?.("models-" + name + "-access");
        this.root.append(heading, this.picker, this.layers);
        if (this.access) this.root.append(this.access.element);
        this.root.append(this.editor, this.output);
    }

    /** Offer repeated source choices without leaving the formula or staging a second set of bindings.
     * @return {HTMLElement} Search field and matching rasters in the current setup.
     */
    buildPicker() {
        const {ui} = this;
        const picker = ui.element("div", "", "models-formula-picker");
        picker.hidden = true;
        picker.id = "models-" + this.name + "-picker";
        this.find.setAttribute("aria-controls", picker.id);
        this.search = ui.element("input");
        this.search.type = "search";
        this.search.placeholder = "Filter rasters by name";
        this.search.setAttribute("aria-label", "Filter rasters by name");
        this.search.addEventListener("input", () => this.renderPicker());
        picker.addEventListener("keydown", event => {
            if (event.defaultPrevented || event.isComposing) return;
            if (event.key === "Enter" && event.target === this.search) event.preventDefault();
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                this.togglePicker();
            }
        });
        this.matches = ui.element("div", "", "models-formula-matches");
        this.matchStatus = ui.element("p", "", "models-help");
        this.matchStatus.setAttribute("role", "status");
        picker.append(this.search, this.button("Done", () => this.togglePicker()), this.matchStatus, this.matches);
        return picker;
    }

    /** Open the source list for consecutive assignments or return to its trigger. @return {void} */
    togglePicker() {
        this.picker.hidden = !this.picker.hidden;
        this.find.setAttribute("aria-expanded", String(!this.picker.hidden));
        if (this.picker.hidden) {
            this.matches.replaceChildren();
            this.matchSignature = null;
            this.find.focus();
        }
        else {
            this.renderPicker();
            this.search.focus();
        }
    }

    /** Match the dataset or any map name and retain the focused result when the map refreshes.
     * @return {void}
     */
    renderPicker() {
        if (this.picker.hidden) return;
        const query = this.search.value.toLowerCase().trim();
        const choices = [];
        for (const choice of this.choices) {
            const source = this.sources.get(choice.value);
            const match = [choice.label, source.sourceName, ...source.mapNames].find(name => name?.toLowerCase().includes(query));
            if (!match) continue;
            const label = [choice.label, match !== choice.label && match, mapVisibility(source)].filter(Boolean).join(" · ");
            choices.push({...choice, label});
        }
        const next = this.state.layers.find(layer => !layer.key)?.alias ?? this.nextVariable().alias;
        const message = choices.length ? "Choose a raster for " + next + ". Each choice fills one row." :
            this.choices.length ? "No matching rasters." : "Add a raster to Map layers to use it here.";
        if (this.matchStatus.textContent !== message) this.matchStatus.textContent = message;
        const signature = JSON.stringify(choices);
        if (signature === this.matchSignature) return;
        this.matchSignature = signature;
        const focused = this.matches.ownerDocument.activeElement;
        const restore = this.matches.contains(focused);
        const buttons = choices.map(({label, value, disabled, group}) => {
            const button = this.button(label, () => this.addLayer(value));
            button.value = value;
            button.disabled = disabled;
            button.append(this.ui.element("small", group));
            return button;
        });
        this.matches.replaceChildren(...buttons);
        if (restore) (buttons.find(button => button.value === focused.value && !button.disabled) ?? this.search).focus();
    }

    /** Group insertion commands by whether they use individual cells or the aligned area.
     * @return {HTMLDetailsElement} Keyboard-accessible examples and function reference.
     */
    buildFunctions() {
        const {ui} = this;
        const details = ui.element("details", "", "models-formula-functions");
        details.append(ui.element("summary", "Functions"));
        for (const [title, functions, suffix, help] of [
            ["Each cell", CELL_FUNCTIONS, ", )",
                "Use sum_available as the whole formula, with one raster per term. Missing terms are skipped. If all are missing, the result is NoData."],
            ["Analysis area", AREA_FUNCTIONS, ")",
                "Use one raster variable per function. Values come from valid cells after resampling to the output grid. For example, a - area_mean(a) gives the difference from the mean."],
        ]) {
            const list = ui.element("div");
            for (const [name, meaning] of Object.entries(functions)) {
                list.append(this.button(name + "(…)", () => this.insert(name + "(", suffix)), ui.element("span", meaning));
            }
            details.append(ui.element("strong", title), list, ui.element("p", help, "models-help"));
        }
        details.append(ui.element("strong", "Comparisons"), ui.element("p",
            "a < 25 gives 1 below 25 and 0 at or above 25. Missing cells stay NoData. Multiply comparisons to test a range, as in (a >= 0) * (a < 25).", "models-help"));
        return details;
    }

    /** Build a form-local action that leaves submission to Run tool.
     * @param {string} label Visible button label.
     * @param {()=>void} action Local edit.
     * @return {HTMLButtonElement} Non-submit button.
     */
    button(label, action) {
        const button = this.ui.element("button", label, "models-action");
        button.type = "button"; button.addEventListener("click", action);
        return button;
    }

    /** Allocate names monotonically so deleting a row never silently retargets its references.
     * @return {{alias:string,nextAlias:number}} Next available name and the following starting index.
     */
    nextVariable() {
        let index = this.state.nextAlias;
        let alias;
        do {
            alias = index <= 26 ? String.fromCharCode(96 + index) : "r" + index;
            index += 1;
        } while (this.state.layers.some(layer => layer.alias === alias));
        return {alias, nextAlias: index};
    }

    /** Add a blank row, or bind a search result to the first empty row before allocating another.
     * @param {string} [key] Chosen raster identity. Omit for a new empty selector.
     * @return {void}
     */
    addLayer(key = "") {
        const {layers} = this.state;
        const empty = key && layers.find(layer => !layer.key);
        if (empty) {
            this.change({layers: layers.map(layer => layer === empty ? {...layer, key} : layer)});
            return;
        }
        const {alias, nextAlias} = this.nextVariable();
        this.change({layers: [...layers, newLayer(alias, key)], nextAlias});
        if (!key) this.rows.get(alias).source.focus();
    }

    /** Insert a variable or operator, or wrap the selected text in a function call.
     * @param {string} token Variable, spaced operator or opening function call.
     * @param {string} [suffix] Text to insert after the selected function argument.
     * @return {void}
     */
    insert(token, suffix = "") {
        const start = this.formula.selectionStart, end = this.formula.selectionEnd;
        const prefix = suffix ? token + this.formula.value.slice(start, end) : token;
        this.formula.setRangeText(prefix + suffix, start, end, "end");
        if (suffix) {
            const caret = start + prefix.length + (end > start ? suffix.length - 1 : 0);
            this.formula.setSelectionRange(caret, caret);
        }
        this.formula.focus();
        this.change({expression: this.formula.value});
    }

    /** Wrap a long selected name without replacing native selection or keyboard behavior.
     * @param {HTMLSelectElement} select Labeled raster or grid selector.
     * @return {{root:HTMLElement,label:HTMLElement}} Field and its visible, multiline value.
     */
    wrappingChoice(select) {
        const root = this.ui.element("div", "", "models-formula-choice");
        const label = this.ui.element("span");
        label.setAttribute("aria-hidden", "true");
        root.append(select, label);
        return {root, label};
    }

    /** Build a raster row with accessible source and resampling controls.
     * @param {string} alias Stable formula variable.
     * @return {{root:HTMLElement,source:HTMLSelectElement,label:HTMLElement,method:HTMLSelectElement,metadata:HTMLElement,remove:HTMLButtonElement}} Row controls.
     */
    buildRow(alias) {
        const {ui, name} = this;
        const root = ui.element("div", "", "models-formula-row");
        const insert = this.button(alias, () => this.insert(alias));
        insert.title = "Insert " + alias + " in formula";
        insert.setAttribute("aria-label", insert.title);
        const source = ui.element("select"), method = ui.element("select");
        const choice = this.wrappingChoice(source);
        const sampling = ui.element("label", "", "models-formula-method");
        sampling.append(ui.element("span", "Resampling"), method);
        const metadata = ui.element("p", "", "models-help");
        const id = "models-" + name + "-" + alias;
        source.id = id + "-source"; source.setAttribute("aria-label", "Raster " + alias);
        method.id = id + "-resampling"; method.setAttribute("aria-label", "Resampling for " + alias);
        metadata.id = id + "-metadata"; source.setAttribute("aria-describedby", metadata.id);
        const update = change => this.change({layers: this.state.layers.map(
            layer => layer.alias === alias ? {...layer, ...change} : layer
        )});
        source.addEventListener("change", () => update({key: source.value}));
        method.addEventListener("change", () => update({resampling: method.value}));
        const remove = this.button("×", () => {
            const index = this.state.layers.findIndex(layer => layer.alias === alias);
            const neighbor = this.state.layers[index + 1] ?? this.state.layers[index - 1];
            this.change({layers: this.state.layers.filter(layer => layer.alias !== alias),
                grid: this.state.grid === alias ? "" : this.state.grid});
            this.rows.get(neighbor.alias).source.focus();
        });
        remove.title = "Remove raster " + alias;
        remove.setAttribute("aria-label", remove.title);
        remove.classList.add("models-formula-remove");
        root.append(insert, choice.root, sampling, remove, metadata);
        this.layers.append(root);
        return {root, source, label: choice.label, method, metadata, remove};
    }

    /** Fetch selected source metadata independently of map rendering and job admission.
     * @param {Map<string,Object>} sources Available source choices.
     * @param {FormulaLayer[]} layers Currently selected raster rows.
     * @return {void}
     */
    refreshMetadata(sources, layers) {
        const selected = new Set(layers.map(layer => layer.key).filter(key => sources.has(key) && sources.get(key).available !== false));
        for (const [key, record] of this.metadata) {
            if (!selected.has(key)) { record.request.abort(); this.metadata.delete(key); }
        }
        for (const key of selected) {
            if (this.metadata.has(key)) continue;
            const record = {request: new AbortController(), description: "Reading grid…"};
            this.metadata.set(key, record);
            void describeRasterSource(sources.get(key), record.request.signal).then(metadata => {
                const [x, rotationX, , rotationY, y] = metadata.transform;
                const sizes = [Math.hypot(x, rotationY), Math.hypot(y, rotationX)];
                const units = {"EPSG:4326": "°", "EPSG:3857": " m"}[metadata.crs] ?? "";
                record.description = metadata.crs + " · " + sizes.map(size => Number(size.toPrecision(9))).join(" × ") + units + " cells";
            }).catch(() => { record.description = "Grid details unavailable."; }).then(() => {
                if (!record.request.signal.aborted) this.render(this.state);
            });
        }
    }

    /** Render current raster options, map visibility, formula and effective grid while retaining focus.
     * @param {RasterFormulaDraft} state Calculator draft.
     * @return {boolean} Whether the captured fields are ready to submit.
     * @throws {TypeError} If a raster identity is invalid.
     */
    render(state) {
        this.state = state;
        const {ui} = this;
        const sources = new Map(state.sources.map(source => [modelSourceKey(source), source]));
        this.sources = sources;
        this.access?.update(sources);
        this.refreshMetadata(sources, state.layers);
        const layerNames = new Set(state.layers.map(layer => layer.alias));
        for (const [alias, row] of this.rows) {
            if (!layerNames.has(alias)) { row.root.remove(); this.rows.delete(alias); }
        }
        this.choices = [...sources].map(([key, source]) => ({
            value: key, label: rasterChoiceLabel(source), disabled: source.available === false,
            group: source.kind === "uploadedRaster" ? "Your uploads" : source.kind === "runArtifact" ? "Completed runs" : "Map layers",
        }));
        const choices = [{value: "", label: "Choose a raster…"}, ...this.choices];
        this.renderPicker();
        for (const layer of state.layers) {
            const row = this.rows.get(layer.alias) ?? this.buildRow(layer.alias);
            this.rows.set(layer.alias, row);
            const missing = layer.key && !sources.has(layer.key);
            ui.options(row.source, missing ? [...choices, {value: layer.key, label: "Previous raster (unavailable)", disabled: true}] : choices, layer.key);
            const methods = layer.resampling === "overview" ? RESAMPLING_WITH_OVERVIEW : RESAMPLING;
            ui.options(row.method, methods, layer.resampling);
            const source = sources.get(layer.key);
            row.label.textContent = source ? rasterChoiceLabel(source) : missing ? "Previous raster (unavailable)" : choices[0].label;
            row.metadata.textContent = [
                source?.kind === "runArtifact" ? "Result of a run" : source?.kind === "uploadedRaster" ? "From user upload" : "",
                source && mapVisibility(source), this.metadata.get(layer.key)?.description,
            ].filter(Boolean).join(" · ");
            row.metadata.hidden = !row.metadata.textContent;
            row.remove.disabled = state.layers.length === 1;
        }
        if (this.formula.value !== state.expression) this.formula.value = state.expression;
        const grids = [{value: "", label: "Choose a grid…"}, ...state.layers.map(layer => ({
            value: layer.alias, label: "Match " + layer.alias + (sources.has(layer.key) ? " · " + sources.get(layer.key).label : ""),
        })), {value: CUSTOM_GRID, label: "Custom grid"}];
        ui.options(this.grid, grids, state.grid);
        const reference = state.layers.find(layer => layer.alias === state.grid);
        const description = this.metadata.get(reference?.key)?.description;
        this.gridChoice.label.textContent = description ? "Match " + reference.alias + " · " + description :
            (grids.find(choice => choice.value === state.grid) ?? grids[0]).label;
        this.custom.hidden = state.grid !== CUSTOM_GRID;
        for (const key of ["crs", "cellWidth", "cellHeight"]) {
            this[key].disabled = this.custom.hidden;
            if (this[key].value !== state[key]) this[key].value = state[key];
        }
        this.gridInfo.hidden = this.custom.hidden;
        this.gridInfo.textContent = state.crs.trim().toUpperCase() === "EPSG:4326"
            ? "Enter cell sizes in degrees." : "Enter cell sizes in the projection’s units.";
        try { captureDraft(state); }
        catch (error) {
            if (!(error instanceof FormulaProblem)) throw error;
            this.showProblem(error);
            return false;
        }
        this.showProblem(null);
        return true;
    }

    /** Keep the first correction beside its field without moving focus during an edit or a refresh.
     * @param {FormulaProblem|null} problem Current capture error, or null once valid.
     * @return {void}
     */
    showProblem(problem) {
        const row = problem && this.rows.get(problem.alias);
        const field = problem && (row ? row.source : this[problem.field]);
        if (field !== this.invalid) {
            this.invalid?.setAttribute("aria-invalid", "false");
            this.invalid?.removeAttribute("aria-errormessage");
            this.invalid = field;
            if (field) {
                field.setAttribute("aria-invalid", "true");
                field.setAttribute("aria-errormessage", this.status.id);
                const host = row?.root ?? (field === this.formula ? this.editor : this.output);
                host.append(this.status);
            }
        }
        const message = problem?.message ?? "";
        if (this.status.textContent !== message) this.status.textContent = message;
        this.status.hidden = !problem;
    }

    /** Cancel reads when Data tools discards this setup. @return {void} */
    dispose() {
        for (const record of this.metadata.values()) record.request.abort();
        this.metadata.clear();
    }
}

/** Create the registered formula input view.
 * @param {Object} ui Data tools element builders.
 * @param {{onInput:(name:string,change:Object)=>void}} callbacks Draft edit actions.
 * @param {string} name Declared input name.
 * @param {{label:string}} definition Recipe input declaration.
 * @return {RasterFormulaView} Editable formula controls.
 */
function buildView(ui, callbacks, name, definition) {
    return new RasterFormulaView(ui, callbacks, name, definition);
}

/** Registered calculator input behavior within Data tools.
 * @type {import("./input-handlers.js").ModelInputHandler}
 */
export const rasterFormulaInputHandler = Object.freeze({
    createDraft, refresh: refreshDraft, capture: captureDraft, restore: restoreDraft,
    describe: describeFormula, buildView, getRasterSources,
});

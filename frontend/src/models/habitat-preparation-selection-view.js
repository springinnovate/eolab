/** Present Catalog preparation selections and their current coverage in Habitat setup. */
import { needsSourceLayerForSelection, vectorSelectionsEqual } from "../selected-area.js";

/** Label prepared areas for both the chooser and its submitted selection.
 * @param {Object} state Preparation selections and Catalog titles from the Habitat draft.
 * @param {{sourceKey:(source:Object)=>string,describeFilter:(filter:Object)=>string}} helpers Ordinary source identity and filter descriptions.
 * @return {{label:string,details:string}[]} Choices in selection order, identifying the source when visible names coincide.
 */
export function describePreparationAreas(state, {sourceKey, describeFilter}) {
    const labels = state.selections.map(selection => {
        const title = state.titles[sourceKey(selection)];
        const name = title && title !== selection.itemId ? title : selection.layerName;
        const layerAlreadyNamed = name === selection.layerName || name.endsWith(` — ${selection.layerName}`);
        return [name, layerAlreadyNamed ? null : selection.layerName, describeFilter(selection.filter)]
            .filter(part => part !== null).join(" · ");
    });
    const counts = new Map();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    return state.selections.map(({collectionId, itemId, assetKey}, index) => {
        const label = labels[index], details = `${label} · Source: ${collectionId} / ${itemId} / ${assetKey}`;
        return {label: counts.get(label) > 1 ? details : label, details};
    });
}

/** Keep Catalog preparation choices separate from manual area and reference controls. */
export class HabitatPreparationSelectionView {
    /** Create the area chooser, map action and coverage status.
     * @param {Object} helpers Existing Models form and selection helpers.
     * @param {(draft:Object)=>Object} helpers.captureSelection Capture the chosen prepared Catalog features.
     * @param {(filter:Object)=>string} helpers.describeFilter Describe the exact feature predicate.
     * @param {(source:Object)=>string} helpers.sourceKey Identify the Catalog Item for display titles.
     * @param {(tag:string,text?:string,className?:string)=>HTMLElement} helpers.element Create text-only elements.
     * @param {(label:string,action:()=>void,className:string)=>HTMLButtonElement} helpers.button Create a styled, non-submitting action button.
     * @param {(id:string,caption:string,input:HTMLElement)=>HTMLLabelElement} helpers.field Label a control.
     * @param {(select:HTMLSelectElement,choices:Object[],selected:string)=>void} helpers.options Update select choices.
     * @param {{onHabitatPreparationSelection:(selection:Object|null)=>void,onAddToMap:()=>void}} handlers Choose an area or add its layer and zoom.
     * @param {string} name Recipe input name for unique accessible IDs.
     * @param {string} label Analysis-area label supplied by the recipe.
     */
    constructor({element, field, button, options, captureSelection, describeFilter, sourceKey}, handlers, name, label) {
        Object.assign(this, {options, captureSelection, describeFilter, sourceKey}); this.selections = [];
        this.root = element("div", "", "models-spatial-input");
        this.source = element("select"); this.source.required = true;
        this.source.addEventListener("change", () => handlers.onHabitatPreparationSelection(
            this.source.value === "" ? null : this.selections[Number(this.source.value)]));
        this.help = element("p", "Areas are configured by your administrator.", "models-help");
        this.selectionDetails = element("p", "", "models-help");
        this.sourceDetails = element("details", "", "models-details");
        this.sourceDetails.append(element("summary", "Area source"), this.selectionDetails);
        this.status = element("p", "", "models-help"); this.status.setAttribute("role", "status");
        this.status.id = "models-" + name + "-prepared-coverage";
        this.source.setAttribute("aria-describedby", this.status.id);
        const mapChoice = element("div", "", "models-habitat-map-choice");
        this.addToMap = button("Add to map and zoom to area", handlers.onAddToMap, "models-action");
        this.mapStatus = element("p", "", "models-help"); this.mapStatus.setAttribute("role", "status");
        mapChoice.append(this.addToMap, this.mapStatus);
        this.root.append(field("models-" + name + "-preparation-selection", label, this.source),
            mapChoice, this.help, this.sourceDetails, this.status);
    }

    /** Show the selected Catalog polygons, their map action status and prepared-input coverage.
     * Preserve full titles without repeating an already named trailing layer.
     * Option indexes belong only to this DOM list; the controller receives the descriptor.
     * @param {Object} draft Habitat draft with selections, optional Catalog titles and coverage.
     * @param {boolean} prepared Whether the area requires a prepared tile check.
     * @return {boolean} Whether the selected area can be submitted.
     */
    render(draft, prepared) {
        const value = draft.setupState;
        this.selections = value.selections;
        const selectedIndex = value.selections.findIndex(selection => vectorSelectionsEqual(selection, value.selectedSelection));
        const areas = describePreparationAreas(value, this);
        this.options(this.source, [{value: "", label: "Choose an area…"},
            ...areas.map(({label}, index) => ({value: String(index), label}))], selectedIndex < 0 ? "" : String(selectedIndex));
        this.selectionDetails.textContent = selectedIndex < 0 ? "" : areas[selectedIndex].details;
        this.sourceDetails.hidden = selectedIndex < 0;
        this.source.disabled = value.loading || !value.loaded || Boolean(value.error) || !value.selections.length;
        this.addToMap.textContent = selectedIndex >= 0 && needsSourceLayerForSelection(value.selectedSelection.filter)
            ? "Add source layer and zoom to selected features" : "Add to map and zoom to area";
        this.addToMap.disabled = this.source.disabled || selectedIndex < 0 || value.addingToMap;
        this.mapStatus.textContent = value.mapMessage;
        this.mapStatus.hidden = !value.mapMessage;
        const choosingArea = value.loaded && !value.loading && !value.error && value.selections.length > 0 &&
            selectedIndex < 0 && !value.unavailable;
        this.status.hidden = choosingArea;
        if (choosingArea) { this.status.textContent = ""; return false; }
        let error = "";
        try { this.captureSelection(draft); } catch (problem) { error = problem.message; }

        this.status.textContent = error || (prepared ? "All required inputs are available." : "The model will use the selected area. Raster coverage varies by product.");
        return !error;
    }
}

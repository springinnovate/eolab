/** Register self-contained Data tools input controls and their draft lifecycle. */
import { vectorInputHandler } from "./vector-input.js";
import { rasterFormulaInputHandler } from "./raster-formula-input.js";

/** One input type's state, capture, restoration and presentation behavior.
 * Registered handlers receive source metadata through composition, never map state.
 * @typedef {Object} ModelInputHandler
 * @property {(definition:Object,context:Object)=>Object} createDraft Create independent editable state from recipe settings and current sources.
 * @property {(state:Object,definition:Object,context:Object)=>void} refresh Update live choices while preserving captured run inputs.
 * @property {(definition:Object,source:Object)=>boolean} [acceptsSelection] Whether this input can take the inspected features.
 * @property {(state:Object,source:Object)=>void} [useSelection] Attach a captured selection and its field metadata to the new draft.
 * @property {(state:Object)=>Object[]} [getRasterSources] Return selected raster metadata for observing completed-run inputs.
 * @property {(state:Object,definition:Object)=>Object|null} capture Return detached invocation data or a declared empty choice, throwing Error for incomplete inputs.
 * @property {(state:Object,value:Object|null,definition:Object)=>void} restore Copy a saved invocation into the newly created draft.
 * @property {(ui:Object,callbacks:Object,name:string,definition:Object)=>{root:HTMLElement,render:(state:Object)=>boolean,dispose?:()=>void}} buildView Build stable controls that report readiness and optionally cancel their reads on disposal.
 * @property {(value:Object|null,definition:Object,formatters:Object)=>string} describe Describe a saved input with recipe-provided labels.
 */

/** Existing input families retain their established controller and view behavior.
 * @type {Set<string>}
 */
const BUILTIN_INPUT_TYPES = new Set(["raster", "optional_raster", "summary_area", "clip_area", "explicit_area",
    "mask_source", "habitat_references", "habitat_stack", "raster_preparation", "temporal_interval", "temporal_reduction", "area_statistic"]);

/** Installed input handlers, independent of individual model recipes.
 * @type {Map<string,ModelInputHandler>}
 */
const INPUT_HANDLERS = new Map([["vector", vectorInputHandler], ["optional_vector", vectorInputHandler], ["raster_formula", rasterFormulaInputHandler]]);

/** Find the setup and saved-value handler for this recipe input.
 * An optional vector with a named empty choice uses the standard vector picker.
 * Other optional vectors keep their operation-defined value format.
 * @param {{type:string,emptyChoiceLabel?:string}} input Installed recipe input.
 * @return {ModelInputHandler|null} Handler, or null for built-in or operation-defined inputs.
 */
export function getModelInputHandler(input) {
    if (input.type === "optional_vector" && !input.emptyChoiceLabel) return null;
    return INPUT_HANDLERS.get(input.type) ?? null;
}

/** Report whether Data tools can edit a declared recipe input.
 * @param {{type:string,emptyChoiceLabel?:string}} input Installed recipe input.
 * @return {boolean} Whether the input has registered or established controls.
 */
export function supportsModelInput(input) { return getModelInputHandler(input) !== null || BUILTIN_INPUT_TYPES.has(input.type); }

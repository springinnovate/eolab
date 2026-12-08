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

/** Find a registered input handler without changing the established input families.
 * @param {string} type Recipe input type.
 * @return {ModelInputHandler|null} Handler, or null for an existing or unsupported type.
 */
export function getModelInputHandler(type) { return INPUT_HANDLERS.get(type) ?? null; }

/** Report whether Data tools can edit the recipe's declared input type.
 * @param {string} type Recipe input type.
 * @return {boolean} Whether the input has registered or established controls.
 */
export function supportsModelInput(type) { return INPUT_HANDLERS.has(type) || BUILTIN_INPUT_TYPES.has(type); }

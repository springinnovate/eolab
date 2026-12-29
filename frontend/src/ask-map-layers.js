/** Offer one completed answer's datasets as a group, with progress and scoped Undo. */

/** @typedef {Extract<import("./ask-results.js").AskReference,{kind:"dataset"}>} Dataset */
/** @typedef {(dataset:Dataset)=>"raster"|"vector"|undefined} LayerKind Supported drawing type. */
/** @typedef {(dataset:Dataset,opacity:number|undefined,signal:AbortSignal)=>Promise<(()=>boolean)|null>} AddLayer
 * Add a layer at the requested opacity or its default when undefined. Return Undo for that view or null if nothing was added.
 */

/** Attach a single map action to the answer and run it once for an explicit request.
 * @param {HTMLElement} answer Completed answer containing the recommendations.
 * @param {Dataset[]} datasets Verified datasets in priority order.
 * @param {Object} options Actions and lifetime of this answer.
 * @param {number} options.answerNumber Visible position of the answer.
 * @param {Map<Dataset,HTMLInputElement>|null} options.choices Checkboxes for a manual batch, keyed by the cited dataset.
 * @param {boolean} options.automatic Whether this turn requested map changes.
 * @param {LayerKind} options.layerKind Identify each layer's drawing type.
 * @param {AddLayer} options.addLayer Publish through the ordinary Catalog command.
 * @param {(dataset:Dataset)=>string|null} options.datasetAction Current map membership and availability.
 * @param {AbortSignal} options.context Stop and retire controls when the map changes.
 * @param {()=>string} options.unavailable Reason access is currently blocked, or an empty string.
 * @param {()=>AbortSignal} options.access Ends when the current access check expires.
 * @param {()=>boolean} options.hasVisibleLayers Whether to leave the current map visible through the additions.
 * @param {()=>void} options.resize Keep the answer navigation current.
 * @returns {void}
 */
export function appendMapBatch(answer, datasets, {
    answerNumber, choices, automatic, layerKind, addLayer, datasetAction, context, unavailable, access, hasVisibleLayers, resize,
}) {
    const doc = answer.ownerDocument;
    const group = doc.createElement("div");
    group.className = "ask-map-batch";
    const status = doc.createElement("span");
    status.setAttribute("role", "status");
    const action = doc.createElement("button");
    const stop = doc.createElement("button");
    action.type = stop.type = "button";
    stop.hidden = true;
    stop.textContent = "Stop adding";
    stop.setAttribute("aria-label", "Stop adding layers from answer " + answerNumber);
    const details = doc.createElement("details");
    details.hidden = true;
    group.append(action, stop, status);
    answer.append(group);
    context.addEventListener("abort", () => group.remove(), {once:true});
    if (!datasets.length) {
        action.hidden = true;
        status.textContent = "No layers to add from the previous answer. Name the datasets you want to add.";
        return;
    }
    /** @type {Array<()=>boolean>} Commands bound to the exact views added by this batch. */
    const removals = [];
    /** @type {AbortController|null} */
    let pending = null;

    /** Read the current choices in answer order. Automatic requests use their exact supplied list.
     * @returns {Dataset[]} Datasets to consider for the next addition.
     */
    function selectedDatasets() {
        return choices ? datasets.filter(dataset => choices.get(dataset).checked) : datasets;
    }

    /** Show the next command and selection count without replacing the focused button.
     * @param {string} [outcome] Result of the last addition or Undo.
     * @returns {void}
     */
    function updateAction(outcome = "") {
        const count = removals.length || selectedDatasets().length;
        const label = removals.length ? "Undo" : datasets.length === 1 ? "Add to map"
            : count === datasets.length ? "Add all to map" : "Add selected to map";
        if (choices) for (const input of choices.values()) input.disabled = removals.length > 0;
        const scope = choices && !removals.length ? count + " of " + datasets.length + " datasets selected" : "";
        status.textContent = [scope, outcome].filter(Boolean).join(" · ");
        action.textContent = label;
        action.disabled = count === 0;
        action.setAttribute("aria-label", label + " — " + count +
            (count === 1 ? " layer" : " layers") + " from answer " + answerNumber);
        action.hidden = false;
        stop.hidden = true;
    }

    /** Add lower-priority rasters first, then overlay vectors. Give the existing
     * map and each new raster equal weight by blending the nth at 1/n opacity.
     * @returns {Promise<void>} Completion after recording the individual outcomes.
     */
    async function add() {
        if (pending || context.aborted) return;
        const reason = unavailable();
        if (reason) {
            updateAction(reason);
            return;
        }
        const selected = selectedDatasets();
        pending = new AbortController();
        const signal = AbortSignal.any([context, access(), pending.signal]);
        const focused = doc.activeElement === action;
        action.hidden = true;
        if (choices) for (const input of choices.values()) input.disabled = true;
        stop.hidden = false;
        if (focused) stop.focus({preventScroll:true});
        details.hidden = true;
        const list = doc.createElement("ul");
        const ordered = selected.slice().reverse().sort((a, b) =>
            Number(layerKind(a) === "vector") - Number(layerKind(b) === "vector"));
        let existing = 0, failed = 0;
        let backgrounds = hasVisibleLayers() ? 1 : 0;
        for (const [index, dataset] of ordered.entries()) {
            if (signal.aborted) break;
            status.textContent = "Adding layer " + (index + 1) + " of " + ordered.length + "…";
            const row = doc.createElement("li");
            let result;
            try {
                const state = datasetAction(dataset);
                if (state === "add") {
                    const raster = layerKind(dataset) === "raster";
                    const overlaid = backgrounds > 0 || removals.length > 0;
                    const opacity = raster ? 1 / (backgrounds + 1) : overlaid ? 0.8 : 1;
                    const undo = await addLayer(dataset, opacity, signal);
                    if (undo) {
                        removals.push(undo);
                        if (raster) backgrounds++;
                        result = "Added";
                    }
                }
                if (!result) {
                    if (signal.aborted) break;
                    const current = datasetAction(dataset);
                    if (current === "reveal" || current === "on-map") {
                        existing++;
                        result = "Already on map";
                    } else {
                        failed++;
                        result = current === "adding" ? "Already being added" : "Unavailable on this map";
                    }
                }
            } catch (error) {
                if (signal.aborted) break;
                failed++;
                result = error.message || "Couldn’t add this layer.";
            }
            row.textContent = dataset.title + " — " + result;
            list.append(row);
        }
        if (context.aborted) return;
        const summary = doc.createElement("summary");
        summary.textContent = "Layer details";
        details.replaceChildren(summary, list);
        details.hidden = !list.children.length;
        group.append(details);
        const counts = [removals.length + " added"];
        if (existing) counts.push(existing + " already on map");
        if (failed) counts.push(failed + " unavailable");
        const returnFocus = doc.activeElement === stop;
        pending = null;
        updateAction((signal.aborted ? "Stopped. " : "") + counts.join(" · "));
        if (returnFocus) action.focus({preventScroll:true});
        resize();
    }

    if (choices) {
        for (const input of choices.values()) input.addEventListener("change", () => {
            details.hidden = true;
            updateAction();
            resize();
        }, {signal:context});
    }
    stop.addEventListener("click", () => pending?.abort(), {signal:context});
    action.addEventListener("click", () => {
        if (!removals.length) return void add();
        const removed = removals.splice(0).reverse().filter(remove => remove()).length;
        details.hidden = true;
        updateAction(removed + (removed === 1 ? " layer removed." : " layers removed."));
        resize();
    }, {signal:context});
    updateAction();
    if (automatic) void add();
}

/** Accessible controls attached to one feature-comparison plot. */

/** Default SVG height and the range available through the plot's grip or slider. */
export const COMPARISON_HEIGHT = Object.freeze({initial: 304, min: 224, max: 672});

/** Anchor a light-dismiss dialog to its native button and return focus on Escape.
 * @param {HTMLButtonElement} trigger Button which opens the dialog.
 * @param {string} name Accessible dialog name.
 * @return {HTMLDivElement} Dialog to populate and mount beside the button.
 */
function anchoredDialog(trigger, name) {
    const panel = trigger.ownerDocument.createElement("div");
    panel.popover = "auto";
    panel.className = "comparison-plot-popover";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", name);
    trigger.type = "button";
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.popoverTargetElement = panel;
    /** Dismiss this dialog before Escape reaches the inspection dock.
     * @param {KeyboardEvent} event Keyboard action within this control.
     * @return {void}
     */
    const escape = event => {
        if (event.key !== "Escape" || !panel.matches(":popover-open")) return;
        event.preventDefault();
        event.stopPropagation();
        panel.hidePopover();
        trigger.focus({preventScroll:true});
    };
    trigger.addEventListener("keydown", escape);
    panel.addEventListener("keydown", escape);
    return panel;
}

/** Add an independent drag grip and a native range control beneath one chart.
 * @param {HTMLElement} card Plot section receiving the controls.
 * @param {string} field Field used to label the controls.
 * @param {number} initialHeight Last chosen height for this field.
 * @param {(height:number)=>void} onHeight Resize the existing plot without changing its data.
 * @return {void}
 */
export function appendPlotHeightControl(card, field, initialHeight, onHeight) {
    const doc = card.ownerDocument;
    const grip = doc.createElement("button");
    grip.className = "comparison-plot-grip";
    grip.textContent = "↕ Plot height";
    const name = "Plot height for " + field;
    grip.setAttribute("aria-label", name);
    const panel = anchoredDialog(grip, name);
    panel.classList.add("comparison-plot-height-controls");
    const label = doc.createElement("label");
    label.textContent = "Plot height";
    const slider = doc.createElement("input");
    slider.type = "range";
    slider.min = String(COMPARISON_HEIGHT.min);
    slider.max = String(COMPARISON_HEIGHT.max);
    slider.step = "1";
    slider.setAttribute("aria-label", name);
    const reading = doc.createElement("output");
    label.append(slider, reading);
    const reset = doc.createElement("button");
    reset.type = "button";
    reset.textContent = "Reset height";
    panel.append(label, reset);
    const strip = doc.createElement("div");
    strip.className = "comparison-plot-size";
    strip.append(grip, panel);
    card.append(strip);

    /** Synchronize both input methods and repaint only the chart they control.
     * @param {number} height Requested SVG height in CSS pixels.
     * @return {void}
     */
    const resize = height => {
        const value = Math.round(Math.max(COMPARISON_HEIGHT.min, Math.min(COMPARISON_HEIGHT.max, height)));
        slider.value = String(value);
        slider.setAttribute("aria-valuetext", value + " pixels");
        reading.textContent = value + " px";
        onHeight(value);
    };
    slider.value = String(initialHeight);
    slider.setAttribute("aria-valuetext", initialHeight + " pixels");
    reading.textContent = initialHeight + " px";
    slider.addEventListener("input", () => resize(Number(slider.value)));
    reset.addEventListener("click", () => resize(COMPARISON_HEIGHT.initial));
    let drag = null;
    let suppressClick = false;
    grip.addEventListener("pointerdown", event => {
        if (event.button !== 0 || drag) return;
        suppressClick = false;
        drag = {id:event.pointerId, y:event.clientY, height:Number(slider.value)};
        grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener("pointermove", event => {
        if (drag?.id !== event.pointerId) return;
        const change = event.clientY - drag.y;
        if (!suppressClick && Math.abs(change) < 4) return;
        suppressClick = true;
        resize(drag.height + change);
    });
    grip.addEventListener("lostpointercapture", () => { drag = null; });
    grip.addEventListener("pointercancel", () => { drag = null; });
    grip.addEventListener("click", event => {
        if (suppressClick && (event.detail !== 0 || event.pointerType)) event.preventDefault();
        suppressClick = false;
    });
}

/** Add the action that reveals this field's selected and whole-layer statistics.
 * @param {HTMLElement} heading Heading that will contain the Statistics button.
 * @param {string} field Name of this field.
 * @param {()=>void} onOpen Request statistics for this field when first opened.
 * @return {HTMLDivElement} Anchored dialog for the statistics table and mean controls.
 */
export function appendPlotStatisticsControl(heading, field, onOpen) {
    const trigger = heading.ownerDocument.createElement("button");
    trigger.className = "comparison-plot-statistics";
    trigger.textContent = "Statistics";
    const panel = anchoredDialog(trigger, "Statistics for " + field);
    trigger.addEventListener("click", onOpen);
    heading.append(trigger, panel);
    return panel;
}

/** Render the complete selection and each original source as distinct statistical scopes.
 * @param {HTMLDivElement} panel Anchored dialog for one plotted field.
 * @param {string} field Raw field name used by the statistics producer.
 * @param {ReturnType<typeof import("./field-statistics.js").summarizeSelectedField>} selection All numeric Y values in the selection.
 * @param {import("./plot-statistics.js").PlotLayerResult[]} layers Original source results, errors and pending states.
 * @param {Set<string>} guides Original layer ids whose mean should be visible.
 * @param {(id:string,checked:boolean)=>void} onGuide Change one layer's guide without reloading data.
 * @return {void}
 */
export function showFieldStatistics(panel, field, selection, layers, guides, onGuide) {
    const doc = panel.ownerDocument;
    const table = doc.createElement("table");
    table.className = "comparison-plot-statistics-table";
    table.setAttribute("aria-label", "Statistics for " + field);
    const head = doc.createElement("thead");
    const header = doc.createElement("tr");
    for (const caption of ["Scope", "Minimum", "Mean", "Maximum", "Valid count"]) {
        const th = doc.createElement("th");
        th.scope = "col";
        th.textContent = caption;
        header.append(th);
    }
    head.append(header);
    const body = doc.createElement("tbody");
    const controls = doc.createElement("div");
    const focusedGuide = panel.contains(doc.activeElement) ? doc.activeElement.dataset.meanSource : null;
    let restore = null;
    const sources = layers.map(layer => {
        const summary = "summaries" in layer ? layer.summaries.find(row => row.field === field) : null;
        const name = layer.label;
        if (summary?.count) {
            const label = doc.createElement("label");
            const checkbox = doc.createElement("input");
            checkbox.type = "checkbox";
            checkbox.checked = guides.has(layer.id);
            checkbox.dataset.meanSource = layer.id;
            const caption = "Show whole-layer mean for " + name;
            checkbox.setAttribute("aria-label", caption);
            checkbox.addEventListener("change", () => onGuide(layer.id, checkbox.checked));
            label.append(checkbox, " " + caption);
            controls.append(label);
            if (focusedGuide === layer.id) restore = checkbox;
        }
        return {label:"Whole layer · " + name, summary,
            message: "pending" in layer ? "Reading whole-layer statistics…" :
                "message" in layer ? layer.message : "This layer has no such numeric field."};
    });
    for (const {label, summary, message} of [{label:"Selected features", summary:selection}, ...sources]) {
        const row = doc.createElement("tr");
        const title = doc.createElement("th");
        title.scope = "row";
        title.textContent = label;
        row.append(title);
        if (summary) {
            for (const value of [summary.minimum, summary.mean, summary.maximum, summary.count]) {
                const cell = doc.createElement("td");
                cell.textContent = value === null ? "—" : String(value);
                row.append(cell);
            }
        } else {
            const cell = doc.createElement("td");
            cell.colSpan = 4;
            cell.textContent = message;
            row.append(cell);
        }
        body.append(row);
    }
    table.append(head, body);
    panel.replaceChildren(table, controls);
    restore?.focus({preventScroll:true});
}

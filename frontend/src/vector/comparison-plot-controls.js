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

/** Add a Statistics disclosure for one graph and return the inline region to mount above its SVG.
 * @param {HTMLElement} card Plot section in which Escape can collapse the statistics.
 * @param {HTMLElement} heading Container for the disclosure button.
 * @param {string} field Original measurement field.
 * @param {boolean} expanded Restore this field's disclosure state.
 * @param {(open:boolean)=>void} onToggle Update the demand for whole-layer statistics.
 * @return {HTMLDivElement} Statistics region controlled by the button.
 */
export function appendPlotStatisticsControl(card, heading, field, expanded, onToggle) {
    const doc = card.ownerDocument;
    const region = doc.createElement("div");
    region.className = "comparison-plot-statistics-detail";
    region.id = "comparison-statistics-" + encodeURIComponent(field);
    region.setAttribute("role", "region");
    region.setAttribute("aria-label", "Statistics for " + field);
    region.hidden = !expanded;
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "histogram-text-action comparison-plot-statistics";
    button.textContent = "Statistics";
    button.setAttribute("aria-controls", region.id);
    button.setAttribute("aria-expanded", String(expanded));
    /** Expand or collapse the in-flow statistics without moving the chart selection.
     * @param {boolean} open Whether the region should be visible. @return {void}
     */
    const disclose = open => {
        region.hidden = !open;
        button.setAttribute("aria-expanded", String(open));
        onToggle(open);
    };
    button.addEventListener("click", () => disclose(region.hidden));
    card.addEventListener("keydown", event => {
        if (event.key !== "Escape" || region.hidden || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        disclose(false);
        button.focus({preventScroll:true});
    });
    heading.append(button);
    return region;
}

/** Put a mean switch for each original source on the plot before any statistics have been requested.
 * @param {HTMLElement} host Controls row above the chart.
 * @param {Map<string,string>} sources Retained source IDs and unambiguous display names.
 * @param {Set<string>} selected Source IDs whose means are enabled for this field.
 * @param {(id:string,checked:boolean)=>void} onGuide Request or remove a whole-layer guide.
 * @return {void}
 */
export function showMeanChoices(host, sources, selected, onGuide) {
    const doc = host.ownerDocument;
    host.replaceChildren();
    const caption = "Show whole-layer mean on plot";
    host.setAttribute("role", "group");
    host.setAttribute("aria-label", caption);
    if (sources.size > 1) {
        const title = doc.createElement("span");
        title.textContent = caption;
        host.append(title);
    }
    for (const [id, name] of sources) {
        const label = doc.createElement("label"), checkbox = doc.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = selected.has(id);
        checkbox.setAttribute("aria-label", sources.size > 1 ? caption + " · " + name : caption);
        checkbox.addEventListener("change", () => onGuide(id, checkbox.checked));
        label.append(checkbox, sources.size > 1 ? name : caption);
        host.append(label);
    }
}

const STATISTIC_FORMAT = new Intl.NumberFormat("en", {maximumSignificantDigits:6});

/** Format a statistic for a compact table or guide, preserving exact integer and fraction values.
 * @param {number|bigint|string|null} value Numeric summary, exact fraction, or absent reading.
 * @return {string} Grouped integer, compact reading, exact fraction, or a missing-value dash.
 */
export function formatPlotStatistic(value) {
    if (value === null) return "—";
    if (typeof value === "string") return value;
    return typeof value === "bigint" || Number.isSafeInteger(value) ? value.toLocaleString("en") : STATISTIC_FORMAT.format(value);
}

/** Display each statistic across selection and original-layer columns. A pending or failed source gets one status cell.
 * @param {HTMLDivElement} region Inline disclosure above the field's graph.
 * @param {string} field Original measurement name.
 * @param {ReturnType<typeof import("./field-statistics.js").summarizeSelectedField>} selection All numeric Y readings in the selection.
 * @param {import("./plot-statistics.js").PlotLayerResult[]} layers Original sources with results, pending states or errors.
 * @return {void}
 */
export function showFieldStatistics(region, field, selection, layers) {
    const doc = region.ownerDocument;
    const table = doc.createElement("table");
    table.className = "comparison-plot-statistics-table";
    table.setAttribute("aria-label", "Statistics for " + field);
    const head = doc.createElement("thead"), header = doc.createElement("tr");
    const body = doc.createElement("tbody");
    const columns = [{label:"Selection", summary:selection}, ...layers.map(layer => ({
        label:layers.length === 1 ? "Whole layer" : "Whole layer · " + layer.label,
        summary:"summaries" in layer ? layer.summaries.find(row => row.field === field) : null,
        message:"pending" in layer ? "Reading whole-layer statistics…" :
            "message" in layer ? layer.message : "This layer has no such numeric field.",
    }))];
    for (const [index, name] of ["", ...columns.map(column => column.label)].entries()) {
        const th = doc.createElement("th");
        th.scope = "col";
        th.textContent = name;
        if (index === 2 && layers.length === 1) th.title = layers[0].label;
        header.append(th);
    }
    head.append(header);
    const measures = [["minimum","Minimum"], ["mean","Mean"], ["maximum","Maximum"], ["count","Valid readings"]];
    for (const [key, label] of measures) {
        const row = doc.createElement("tr"), title = doc.createElement("th");
        title.scope = "row";
        title.textContent = label;
        row.append(title);
        for (const {summary, message} of columns) {
            if (!summary && key !== "minimum") continue;
            const cell = doc.createElement("td");
            if (summary) {
                const value = summary[key];
                cell.textContent = formatPlotStatistic(value);
                if (value !== null) cell.title = String(value);
            } else {
                cell.rowSpan = measures.length;
                cell.className = "comparison-statistics-status";
                cell.textContent = message;
            }
            row.append(cell);
        }
        body.append(row);
    }
    table.append(head, body);
    region.replaceChildren(table);
}

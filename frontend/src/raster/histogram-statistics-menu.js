/** Show measures from one histogram sample and copy its chart labels at source precision. */
import { formatHistogramMagnitude } from "./histogram-axes.js";
import { createHistogramPopover } from "./histogram-popover.js";

/** @typedef {{key:string,label:string,name:string,value:number,formatted:string}} HistogramMeasure */

/** Own the annotation choices, original sample readouts and clipboard feedback for one chart. */
export class HistogramStatisticsMenu {
    /** Build the menu using the same sample as the histogram.
     * @param {Document} doc Owning document.
     * @param {Object} sample Validated raster statistics for the whole sample.
     * @param {string} valueLabel Chart axis label, including the declared unit when available.
     * @param {Set<string>} selected Choices retained by the histogram view for this raster.
     * @param {()=>void} redraw Repaint the current bins after a marker is toggled.
     */
    constructor(doc, sample, valueLabel, selected, redraw) {
        this.doc = doc;
        this.selected = selected;
        this.inputs = new Map();
        this.copyAttempt = 0;
        const unit = /^Raster value \((.+)\)$/.exec(valueLabel)?.[1];
        /** Format a compact readout with the analyzed band's unit.
         * @param {number} value Sample measure in band units.
         * @return {string} Display text, including an unrepresentable range when applicable.
         */
        const format = value => Number.isFinite(value)
            ? formatHistogramMagnitude(value, 5) + (unit ? " " + unit : "") : "Exceeds numeric range";
        this.measures = [
            {key:"minimum", label:"Min", name:"Minimum", value:sample.sampleMinimum},
            {key:"mean", label:"Mean", name:"Mean", value:sample.sampleMean},
            {key:"median", label:"Median", name:"Median", value:sample.percentiles.p50},
            {key:"maximum", label:"Max", name:"Maximum", value:sample.sampleMaximum},
        ].map(measure => ({...measure, formatted: format(measure.value)}));
        this.root = doc.createElement("div");
        this.root.className = "histogram-statistics-menu";
        const {trigger, panel} = createHistogramPopover(doc, "Statistics", "Histogram statistics");
        this.trigger = trigger;
        const choices = doc.createElement("fieldset");
        const legend = doc.createElement("legend");
        legend.textContent = "Show on chart";
        choices.append(legend);
        for (const measure of this.measures) {
            const row = doc.createElement("label");
            const input = doc.createElement("input");
            input.type = "checkbox";
            input.checked = selected.has(measure.key);
            input.dataset.statistic = measure.key;
            input.addEventListener("change", () => {
                if (input.checked) selected.add(measure.key);
                else selected.delete(measure.key);
                redraw();
            });
            const name = doc.createElement("span");
            name.textContent = measure.name;
            const value = doc.createElement("span");
            value.textContent = measure.formatted;
            row.append(input, name, value);
            choices.append(row);
            this.inputs.set(measure.key, input);
        }
        const details = doc.createElement("dl");
        for (const [name, number] of [["Range", sample.sampleMaximum - sample.sampleMinimum],
            ["Std. deviation", sample.sampleStandardDeviation]]) {
            const term = doc.createElement("dt"), value = doc.createElement("dd");
            term.textContent = name;
            value.textContent = format(number);
            details.append(term, value);
        }
        panel.append(choices, details);
        this.feedback = doc.createElement("div");
        this.feedback.className = "histogram-copy-feedback";
        this.feedback.popover = "auto";
        this.feedback.setAttribute("role", "status");
        this.feedback.addEventListener("keydown", event => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            this.feedback.hidePopover();
            this.copySource?.focus({preventScroll:true});
        });
        this.root.append(trigger, panel, this.feedback);
    }

    /** Mark choices beyond the displayed bins and return the selected, visible measures.
     * @param {number} minimum First displayed bin edge.
     * @param {number} maximum Last displayed bin edge.
     * @return {HistogramMeasure[]} Chart labels in menu order with exact sample values.
     */
    visibleMeasures(minimum, maximum) {
        return this.measures.filter(measure => {
            const outside = measure.value < minimum || measure.value > maximum;
            const input = this.inputs.get(measure.key);
            const label = measure.name + " " + measure.formatted + (outside ? ", outside displayed range" : "");
            input.setAttribute("aria-label", label);
            input.parentElement.title = label;
            input.parentElement.dataset.outside = String(outside);
            return !outside && this.selected.has(measure.key);
        });
    }

    /** Copy the unformatted number and acknowledge it beside the activated label.
     * @param {number} value Original sample statistic.
     * @param {SVGElement} target Activated chart label.
     * @return {Promise<void>} Settles after clipboard feedback or manual selection is available.
     */
    async copy(value, target) {
        const attempt = ++this.copyAttempt;
        clearTimeout(this.copyTimer);
        const text = String(value);
        let copied = false;
        try {
            await this.doc.defaultView.navigator.clipboard.writeText(text);
            copied = true;
        } catch {
            // Browsers can deny clipboard access. Offer the same numeric value for manual copy.
        }
        if (attempt !== this.copyAttempt || !target.isConnected) return;
        this.copySource = target;
        const box = target.getBoundingClientRect();
        const feedback = this.feedback;
        feedback.replaceChildren();
        let field;
        if (copied) feedback.textContent = "Copied to clipboard";
        else {
            const label = this.doc.createElement("label");
            label.textContent = "Select and copy this value";
            field = this.doc.createElement("input");
            field.readOnly = true;
            field.value = text;
            label.append(field);
            feedback.append(label);
        }
        feedback.showPopover();
        const {width, height} = feedback.getBoundingClientRect();
        const {innerWidth, innerHeight} = this.doc.defaultView;
        feedback.style.left = Math.max(4, Math.min(box.left, innerWidth - width - 4)) + "px";
        feedback.style.top = (box.bottom + height + 8 <= innerHeight ? box.bottom + 4 : Math.max(4, box.top - height - 4)) + "px";
        if (copied) this.copyTimer = setTimeout(() => feedback.hidePopover(), 1600);
        else { field.focus(); field.select(); }
    }

    /** Cancel pending feedback and detach this chart's menu and popovers.
     * @return {void}
     */
    dispose() {
        ++this.copyAttempt;
        clearTimeout(this.copyTimer);
        this.root.remove();
    }
}

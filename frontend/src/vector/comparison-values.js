/** Exact, searchable feature comparison table with stable observation identity. */
import { isNumericFeatureValue } from "./inspection-observation.js";

/** Display each original feature even if one of its chart coordinates is missing. */
export class ComparisonValues {
    /**
     * @param {Document} doc Owning document.
     * @param {(index:number,field:string|null)=>void} select Inspect an observation without moving the map.
     * @param {()=>void} sort Reverse the explicit X sort order.
     */
    constructor(doc, select, sort) {
        this.doc = doc;
        this.select = select;
        this.sort = sort;
        this.head = doc.querySelector("#vector-time-series-table-head");
        this.body = doc.querySelector("#vector-time-series-table-body");
        this.entries = new Map();
    }

    /** Release the last page's rows when the results or selection change. @return {void} */
    clear() {
        this.entries.clear();
        this.body.replaceChildren();
        this.head.replaceChildren();
    }

    /**
     * Build one page with the chosen ID field, explicit X and all selected Y values.
     * @param {import("./time-series.js").ComparisonRow[]} rows Visible rows in X order.
     * @param {string[]} labels Display labels indexed by original observation position.
     * @param {string|null} labelField Display ID field, or null for original ID.
     * @param {import("./time-series.js").VectorTimeSeriesSettings} settings Comparison axes and order.
     * @param {ReturnType<typeof import("./comparison-labels.js").comparisonFieldDisplay>} display Source-specific names and units.
     * @return {void}
     */
    render(rows, labels, labelField, {xField, yFields, direction}, display) {
        this.clear();
        const headers = [labelField ?? "Feature ID", ...(xField === null ? [] : [xField]), ...yFields];
        for (const [i, field] of headers.entries()) {
            const th = this.doc.createElement("th");
            th.setAttribute("scope", "col");
            const caption = i === 0 ? field : display.fieldLabel(field);
            if (i === 1 && xField !== null) {
                const sort = this.doc.createElement("button");
                sort.type = "button";
                sort.textContent = caption + (direction === "ascending" ? " ↑" : " ↓");
                sort.setAttribute("aria-label", "Sort by " + caption + (direction === "ascending" ? " descending" : " ascending"));
                sort.addEventListener("click", this.sort);
                th.setAttribute("aria-sort", direction);
                th.append(sort);
            } else th.textContent = caption;
            this.head.append(th);
        }
        for (const row of rows) {
            const {observation, sourceIndex} = row;
            const tr = this.doc.createElement("tr");
            const id = this.doc.createElement("th");
            id.setAttribute("scope", "row");
            const pick = this.doc.createElement("button");
            pick.type = "button";
            pick.textContent = labels[sourceIndex];
            pick.addEventListener("click", () => this.select(sourceIndex, null));
            id.append(pick);
            tr.append(id);
            if (xField !== null) {
                const td = this.doc.createElement("td");
                td.textContent = display.formatValue(observation, xField, row.xValue);
                tr.append(td);
            }
            const cells = new Map();
            for (const field of yFields) {
                const cell = this.doc.createElement("td");
                const button = this.doc.createElement("button");
                const value = observation.properties[field];
                button.type = "button";
                button.textContent = display.formatValue(observation, field, isNumericFeatureValue(value) ? value : null);
                button.setAttribute("aria-label", labels[sourceIndex] + " · " + field + " · " + button.textContent);
                button.addEventListener("click", () => this.select(sourceIndex, field));
                cell.append(button);
                cells.set(field, button);
                tr.append(cell);
            }
            tr.addEventListener("click", event => {
                if (!event.target.closest("button")) this.select(sourceIndex, null);
            });
            this.entries.set(sourceIndex, {tr, pick, cells});
            this.body.append(tr);
        }
    }

    /**
     * Highlight the selected observation and its active measurement on this page.
     * @param {number|null} index Original observation position.
     * @param {string|null} field Selected Y measurement.
     * @return {void}
     */
    highlight(index, field) {
        for (const [rowIndex, {tr, pick, cells}] of this.entries) {
            const current = rowIndex === index;
            tr.setAttribute("aria-current", String(current));
            pick.setAttribute("aria-pressed", String(current));
            for (const [name, button] of cells) button.setAttribute("aria-pressed", String(current && name === field));
        }
    }

    /**
     * Focus and reveal the selected feature's ID on the displayed page.
     * @param {number} index Original observation position.
     * @return {void}
     */
    focus(index) {
        const entry = this.entries.get(index);
        if (entry) entry.pick.focus();
    }
}

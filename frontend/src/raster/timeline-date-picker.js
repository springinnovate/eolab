import {hasExclusiveEnd, observationDate, observationLabel} from "../observation-period.js";

const dateFormat = new Intl.DateTimeFormat("en-GB", {day: "numeric", month: "short", year: "numeric", timeZone: "UTC"});
const monthFormat = new Intl.DateTimeFormat("en-GB", {month: "short", year: "numeric", timeZone: "UTC"});
const monthName = new Intl.DateTimeFormat("en-GB", {month: "long", timeZone: "UTC"});

/** Replace choices only when values or labels change, preserving an open select and focus.
 * @param {HTMLSelectElement} select Native select.
 * @param {string[][]} choices Value/label pairs.
 * @return {void}
 */
export function setOptions(select, choices) {
    if (select.options.length === choices.length && choices.every(([value, label], i) =>
        select.options[i].value === value && select.options[i].textContent === label)) return;
    select.replaceChildren(...choices.map(([value, label]) => {
        const option = select.ownerDocument.createElement("option");
        option.value = value;
        option.textContent = label;
        return option;
    }));
}

/** Format the covered date and optional clock separately for the compact date button.
 * @param {string} time Exact UTC key.
 * @param {string} [period] Declared precision or interval convention.
 * @param {string} [start] Inclusive start of an explicit interval.
 * @return {string[]} Visible date and optional UTC clock text.
 */
export function dateParts(time, period, start) {
    const day = observationDate(time, period), date = new Date(day);
    if (period === "explicit" || period === "ending") return [observationLabel(time, period, start), ""];
    if (["year", "calendar_year"].includes(period)) return [day.slice(0, 4), ""];
    if (["month", "calendar_month"].includes(period)) return [monthFormat.format(date), ""];
    const clock = time.slice(11, 19).replace(/:00$/, "");
    return [dateFormat.format(date), ["day", "calendar_day"].includes(period) ? "" : clock + " UTC"];
}

/** Keep each UTC timestamp on one line while the surrounding Timeline text wraps.
 * @param {HTMLElement} element Date heading, range summary or selected interval.
 * @param {string} text Visible label with ISO or abbreviated month dates.
 * @return {void}
 */
export function setTimelineDateText(element, text) {
    if (element.textContent === text) return;
    const parts = text.split(/((?:\d{1,2} [A-Z][a-z]+ \d{4},|\d{4}-\d{2}-\d{2}) \d{2}:\d{2}(?::\d{2})?(?: UTC)?)/g);
    if (parts.length === 1) {
        element.textContent = text;
        return;
    }
    element.replaceChildren(...parts.map((part, index) => {
        if (index % 2 === 0) return part;
        const timestamp = element.ownerDocument.createElement("span");
        timestamp.className = "timeline-timestamp";
        timestamp.textContent = part;
        return timestamp;
    }));
}

/** Show only the years, months or times needed to choose one actual observation. */
export class TimelineDatePicker {
    /** @param {Object<string,HTMLElement>} c Timeline controls by name.
     * @param {(time:string)=>void} select Commit the exact chosen observation.
     * @param {AbortSignal} signal Lifetime of event subscriptions.
     */
    constructor(c, select, signal) {
        this.c = c;
        const options = {signal};
        c.cancel.addEventListener("click", () => this.close(true), options);
        c.apply.addEventListener("click", () => {
            if (this.choice) { const time = this.choice; this.close(true); select(time); }
        }, options);
        for (const field of [c.day, c.hour, c.year, c.month]) {
            field.addEventListener("change", () => this.#choices(), options);
        }
    }

    /** Open at the displayed or selected time, with enough choices to reach any real observation.
     * @param {import("./raster-viewer.js").TemporalMapTimeline} timeline Active variable.
     * @param {string} time Displayed or selected UTC key.
     * @param {boolean} drawn Whether the initial time was drawn on the map.
     * @return {void}
     */
    open(timeline, time, drawn) {
        const {axis, months, period} = this.timeline = timeline, c = this.c;
        const index = axis.nearest(Date.parse(time)), key = axis.time(index), day = observationDate(key, period);
        const annual = ["year", "calendar_year"].includes(period);
        const monthly = ["month", "calendar_month"].includes(period);
        c.dayField.hidden = c.hourField.hidden = annual || monthly;
        c.yearField.hidden = !(annual || monthly);
        c.monthField.hidden = !monthly;
        c.day.value = day;
        c.day.min = observationDate(axis.time(0), period);
        c.day.max = observationDate(axis.time(axis.count - 1), period);
        const years = [...new Set(months.map(month => month.slice(0, 4)))];
        setOptions(c.year, years.map(year => [year, year]));
        c.year.value = day.slice(0, 4);
        c.counter.textContent = (drawn ? "On map" : "Selection") + " · observation " +
            (index + 1).toLocaleString() + " of " + axis.count.toLocaleString();
        c.picker.hidden = false;
        c.jump.setAttribute("aria-expanded", "true");
        this.#choices(key);
        (c.dayField.hidden ? c.year : c.day).focus();
    }

    /** Offer available dates and times, show a lone interval in full and disable unavailable choices.
     * @param {string} [preferred] Initial UTC key when opening the picker.
     * @return {void}
     */
    #choices(preferred) {
        const c = this.c, {axis, months, period} = this.timeline;
        let prefix;
        if (c.yearField.hidden) prefix = c.day.value;
        else if (c.monthField.hidden) prefix = c.year.value;
        else {
            const available = months.filter(month => month.startsWith(c.year.value));
            const retain = preferred ? observationDate(preferred, period).slice(0, 7) : c.month.value;
            setOptions(c.month, available.map(month => [month, monthName.format(new Date(month + "-01"))]));
            c.month.value = available.includes(retain) ? retain : available[0];
            prefix = c.month.value;
        }
        const first = prefix ? axis.boundary(prefix) : 0, end = prefix ? axis.boundary(prefix, true) : 0;
        this.choice = first < end ? axis.time(first) : null;
        if (!c.dayField.hidden) {
            const retain = preferred ?? c.hour.value, choices = [];
            for (let i = first; i < end; i++) {
                const key = axis.time(i);
                choices.push([key, period === "explicit" || period === "ending" ?
                    observationLabel(key, period, axis.start(i)) :
                    key.slice(11, 19).replace(/:00$/, "")]);
            }
            setOptions(c.hour, choices);
            // A lone period can wrap in full instead of being clipped by the native time menu.
            c.hour.hidden = (period === "explicit" || period === "ending") && choices.length === 1;
            c.interval.hidden = !c.hour.hidden;
            if (c.hour.hidden) setTimelineDateText(c.interval, choices[0][1]);
            c.hourField.hidden = ["day", "calendar_day"].includes(period) && choices.length <= 1;
            c.hour.value = choices.some(([key]) => key === retain) ? retain : this.choice ?? "";
            this.choice = c.hour.value || null;
        }
        c.apply.disabled = !this.choice;
        c.pickerError.hidden = Boolean(this.choice);
        c.pickerError.textContent = this.choice ? "" : "No observations on this date. Choose another date.";
    }

    /** Dismiss the picker and optionally return keyboard focus to the date.
     * @param {boolean} [returnFocus] Restore focus after an explicit dismissal.
     * @return {void}
     */
    close(returnFocus = false) {
        this.c.picker.hidden = true;
        this.c.jump.setAttribute("aria-expanded", "false");
        if (returnFocus) this.c.jump.focus();
    }
}

/** Draw a bounded set of elapsed-time reference marks with clickable sparse annual observations.
 * @param {Object<string,HTMLElement>} c Timeline controls.
 * @param {import("./observation-axis.js").ObservationAxis} axis Full series.
 * @param {number} width Available track width in CSS pixels.
 * @param {(time:string)=>void} select Commit an annual observation.
 * @return {void}
 */
export function drawTimeTicks(c, axis, width, select) {
    const first = axis.keys.at(0), last = axis.keys.at(axis.count - 1);
    const ratio = instant => (instant - first) / (last - first || 1);
    const annual = ["year", "calendar_year"].includes(axis.period);
    const sparse = annual && axis.count <= 7;
    const ticks = [];
    if (sparse) {
        for (let i = 0; i < axis.count; i++) ticks.push(axis.keys.at(i));
    } else {
        ticks.push(first);
        const firstYear = Number(observationDate(axis.time(0), axis.period).slice(0, 4));
        const lastYear = Number(observationDate(axis.time(axis.count - 1), axis.period).slice(0, 4));
        const spacing = Math.max(1, Math.ceil((lastYear - firstYear) / 4));
        for (let year = firstYear + spacing; year <= lastYear; year += spacing) {
            const instant = Date.parse(String(year).padStart(4, "0") + "-01-01T00:00Z") + (hasExclusiveEnd(axis.period) ? 1000 : 0);
            if ((1 - ratio(instant)) * width > 44 && ratio(instant) * width > 44) ticks.push(instant);
        }
        if (last > first) ticks.push(last);
    }
    const marks = [], labels = [];
    let lastLabel = -Infinity;
    for (const [i, instant] of ticks.entries()) {
        const x = ratio(instant), position = x * 100 + "%";
        const mark = c.marks.ownerDocument.createElement("span");
        mark.className = "timeline-mark" + (sparse ? " timeline-point" : "");
        mark.style.left = position;
        marks.push(mark);
        const edge = i === 0 || i === ticks.length - 1;
        if (!edge && (x * width - lastLabel < 44 || (1 - x) * width < 44)) continue;
        lastLabel = x * width;
        const key = new Date(instant).toISOString();
        const label = c.ticks.ownerDocument.createElement(sparse ? "button" : "span");
        label.className = "timeline-tick" + (!sparse && !edge && i % 2 ? " timeline-minor" : "");
        label.style.left = position;
        const day = observationDate(key, axis.period);
        const shortRange = last - first < 32 * 86400000;
        label.textContent = annual || !edge ? day.slice(0, 4) : shortRange ?
            (last - first < 86400000 ? key.slice(11, 16) : dateFormat.format(new Date(day))) : monthFormat.format(new Date(day));
        if (sparse) {
            label.type = "button"; label.value = key;
            label.setAttribute("aria-label", "Show " + label.textContent);
            label.addEventListener("click", () => select(key));
        }
        labels.push(label);
    }
    c.marks.replaceChildren(...marks);
    c.ticks.replaceChildren(...labels);
}

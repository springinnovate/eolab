import {observationDate} from "../observation-period.js";

/** @typedef {{times:number[][], starts?:number[][],rangeCache?:{width:number,height:number}}} TimelineRuns Observation time runs and the published range-cache grid, when prepared. */

/** Find the first position satisfying a monotone predicate.
 * @param {number} length Number of ordered entries.
 * @param {(index:number)=>boolean} matches True from the desired position onward.
 * @return {number} Matching index, or length after the last entry.
 */
function lowerBound(length, matches) {
    let lo = 0, hi = length;
    while (lo < hi) {
        const middle = Math.floor((lo + hi) / 2);
        if (matches(middle)) hi = middle;
        else lo = middle + 1;
    }
    return lo;
}

/** Allow ordinal access to a run list without expanding it into individual timestamps. */
class TimeRuns {
    /** @param {number[][]} runs Catalog triples, in observation order. */
    constructor(runs) {
        this.count = 0;
        this.runs = runs.map(([first, spacing, count]) => {
            this.count += count;
            return {first, spacing, end: this.count};
        });
    }

    /** @param {number} index Zero-based admitted observation.
     * @return {number} UTC epoch milliseconds at that position.
     */
    at(index) {
        const pos = lowerBound(this.runs.length, i => this.runs[i].end > index);
        const run = this.runs[pos], offset = pos ? this.runs[pos - 1].end : 0;
        return (run.first + run.spacing * (index - offset)) * 1000;
    }
}

/** Navigate the admitted time coordinate of one variable, including gaps and exclusive interval ends. */
export class ObservationAxis {
    /** @param {TimelineRuns} timeline Catalog time index.
     * @param {string} [period] Declared label convention of the source.
     */
    constructor(timeline, period) {
        this.rangeCache = timeline.rangeCache ?? null;
        this.keys = new TimeRuns(timeline.times);
        this.starts = timeline.starts && new TimeRuns(timeline.starts);
        this.count = this.keys.count;
        this.period = period;
    }

    /** @param {number} index Zero-based admitted observation.
     * @return {string} Exact Catalog selection key in UTC.
     */
    time(index) { return new Date(this.keys.at(index)).toISOString(); }

    /** @param {number} index Zero-based admitted observation.
     * @return {string|undefined} Inclusive start of an explicitly bounded observation.
     */
    start(index) { return this.starts && new Date(this.starts.at(index)).toISOString(); }

    /** @param {number} instant UTC epoch milliseconds.
     * @return {number} First ordinal on or after the instant, or count past the end.
     */
    lower(instant) { return lowerBound(this.count, i => this.keys.at(i) >= instant); }

    /** @param {number} instant UTC epoch milliseconds on the elapsed-time track.
     * @return {number} Nearest actual observation, preferring the earlier one on a tie.
     */
    nearest(instant) {
        const after = this.lower(instant);
        if (after === 0) return 0;
        if (after === this.count) return after - 1;
        return instant - this.keys.at(after - 1) <= this.keys.at(after) - instant ? after - 1 : after;
    }

    /** @param {string} value Covered YYYY, YYYY-MM or YYYY-MM-DD.
     * @param {boolean} [after] Find the first observation strictly after this period.
     * @return {number} Index into the full series, or count after the end.
     */
    boundary(value, after = false) {
        return lowerBound(this.count, i => {
            const covered = observationDate(this.time(i), this.period).slice(0, value.length);
            return after ? covered > value : covered >= value;
        });
    }

    /** Find the adjacent observation or first observation of the adjacent populated calendar period.
     * @param {string} from Current UTC key, including a missing saved selection.
     * @param {string} step One of all, day, month or year.
     * @param {number} direction Positive for next, negative for previous.
     * @return {string|null} Actual destination, or null at the edge of coverage.
     */
    neighbor(from, step, direction) {
        let index;
        if (step === "all") {
            index = direction > 0 ? this.lower(Date.parse(from) + 1) : this.lower(Date.parse(from)) - 1;
        } else {
            const width = {day: 10, month: 7, year: 4}[step];
            const covered = observationDate(from, this.period).slice(0, width);
            index = direction > 0 ? this.boundary(covered, true) : this.boundary(covered) - 1;
            if (direction < 0 && index >= 0) {
                index = this.boundary(observationDate(this.time(index), this.period).slice(0, width));
            }
        }
        return index >= 0 && index < this.count ? this.time(index) : null;
    }

    /** Materialize just one populated month for the existing Map contents control.
     * @param {string} month Covered UTC month.
     * @return {{times:string[],interval_starts?:Object<string,string>}} Exact keys and inclusive interval starts.
     */
    monthChoices(month) {
        const first = this.boundary(month), end = this.boundary(month, true);
        const times = [], interval_starts = this.starts ? {} : undefined;
        for (let i = first; i < end; i++) {
            const time = this.time(i);
            times.push(time);
            if (interval_starts) interval_starts[time] = this.start(i);
        }
        return {times, interval_starts};
    }
}

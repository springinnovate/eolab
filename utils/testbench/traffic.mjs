/** Count only EOLab traffic, independently of how often the dashboard refreshes. */

/** @typedef {import("./session.mjs").Transfer & {user:string, startedAt:number}} Pending */

/** @typedef {Pending & {time:number,ms:number,outcome:string,detail:string}} Result */
/** @typedef {{started:number,finished:number,sent:number,received:number}} Counters */

/** Track finished reads and a rolling response-time sample for one route or the full test. */
class Outcomes {
    finished = 0;
    failed = 0;
    /** @type {number[]} */
    durations = [];

    /** Count one completed read and keep the latest 200 timings.
     * @param {number} ms Elapsed milliseconds.
     * @param {boolean} failed Whether the operation failed.
     * @returns {void} */
    add(ms, failed) {
        this.finished++;
        if (failed) this.failed++;
        this.durations.push(ms);
        if (this.durations.length > 200) this.durations.shift();
    }

    /** Report nearest-rank timings across completed reads, including failures.
     * @returns {{finished:number,failed:number,median:number|null,p95:number|null}} Counts and milliseconds. */
    report() {
        const times = [...this.durations].sort((a, b) => a - b);
        return {finished: this.finished, failed: this.failed,
            median: times[Math.ceil(times.length / 2) - 1] ?? null,
            p95: times[Math.ceil(times.length * .95) - 1] ?? null};
    }
}

/**
 * Keep totals for a run, a minute of rates and the latest request outcomes.
 * Time arguments use the same monotonic millisecond clock throughout a run.
 */
export class Traffic {
    /** @type {Set<Pending>} */
    active = new Set();
    all = new Outcomes();
    /** @type {Map<string,Outcomes>} */
    routes = new Map();
    cancelled = 0;
    sent = 0;
    received = 0;
    /** @type {Counters[]} */
    history = [];
    /** @type {Result[]} */
    recent = [];

    /** @param {number} now Start of the first reporting interval. */
    constructor(now) {
        this.previous = {now, started: 0, finished: 0, sent: 0, received: 0};
    }

    /**
     * Register one in-flight read before dispatch.
     * @param {string} user Group and user number, or the initial site check.
     * @param {number} now Start of the request.
     * @returns {Pending} Mutable counters updated by the HTTP connection.
     */
    begin(user, now) {
        const request = {user, startedAt: now, path: "", status: 0, sent: 0, received: 0};
        this.active.add(request);
        return request;
    }

    /**
     * Retain bytes even on interrupted reads. Exclude operator cancellations
     * from failures, completed requests and response-time percentiles.
     * @param {Pending} request Measured read.
     * @param {number} now End time.
     * @param {"ok"|"failed"|"cancelled"} outcome Client result.
     * @param {string} detail Short summary without response bodies or cookies.
     * @returns {void}
     */
    finish(request, now, outcome, detail) {
        this.active.delete(request);
        this.sent += request.sent;
        this.received += request.received;
        const ms = Math.round(now - request.startedAt);
        if (outcome === "cancelled") {
            this.cancelled++;
        } else {
            this.all.add(ms, outcome === "failed");
            if (!this.routes.has(request.path)) this.routes.set(request.path, new Outcomes());
            this.routes.get(request.path).add(ms, outcome === "failed");
        }
        this.recent.unshift({...request, time: Date.now(), ms, outcome, detail});
        if (this.recent.length > 50) this.recent.pop();
    }

    /** Include data already transferred for unfinished reads.
     * @returns {Counters} Run totals. */
    totals() {
        let {sent, received} = this;
        const {finished} = this.all;
        for (const read of this.active) {
            sent += read.sent;
            received += read.received;
        }
        return {started: finished + this.cancelled + this.active.size, finished, sent, received};
    }

    /** Sample rates over actual elapsed time, even after a delayed timer.
     * @param {number} now Current time.
     * @returns {void} */
    sample(now) {
        const seconds = (now - this.previous.now) / 1000;
        if (seconds < 1) return;
        const totals = this.totals();
        const rates = {...totals};
        for (const key of Object.keys(totals)) rates[key] = (totals[key] - this.previous[key]) / seconds;
        this.history.push(rates);
        if (this.history.length > 60) this.history.shift();
        this.previous = {now, ...totals};
    }

    /** Return run totals, timings by route, recent results and rates for the panel.
     * @returns {Counters & ReturnType<Outcomes["report"]> & {active:number,cancelled:number,
     * routes:Array<{path:string} & ReturnType<Outcomes["report"]>>,recent:Result[],history:Counters[]}} Live snapshot. */
    report() {
        const routes = Array.from(this.routes, ([path, results]) => ({path, ...results.report()}));
        return {...this.totals(), ...this.all.report(), active: this.active.size,
            cancelled: this.cancelled, routes, recent: this.recent, history: this.history};
    }
}

/** Reconcile live groups without restarting unrelated browser sessions. */
import {checkGroups, takeStep} from "./activities.mjs";
import {Session} from "./session.mjs";
import {Traffic} from "./traffic.mjs";

/** @typedef {import("./activities.mjs").Group} Group */
/** @typedef {{name:string, group:Group, state:import("./activities.mjs").VisitorState,
 * session:Session, lifetime:AbortController, due:number, busy:boolean}} Visitor */

/** Release removed sessions and interrupt any reads in progress.
 * @param {Visitor} visitor User leaving the test.
 * @returns {void} */
function retire(visitor) {
    visitor.lifetime.abort();
    visitor.session.close();
}

/** Drive a single local test run. The server supplies the clock and control heartbeat. */
export class Bench {
    /** @type {Group[]} */
    groups = [{id: 1, users: 1, behavior: "search", pace: 12, query: ""}];
    /** @type {Map<string,Visitor>} */
    visitors = new Map();
    phase = "Stopped";
    message = "";
    version = "";
    revision = 0;
    traffic = new Traffic(performance.now());
    lastContact = 0;
    consecutiveErrors = 0;

    /** @param {import("./session.mjs").Target} target Fixed EOLab destination. */
    constructor(target) {
        this.target = target;
    }

    /**
     * Apply all rows atomically. Only leaving users lose their sessions.
     * A changed search discards the old results even if a read is pending.
     * @param {Group[]} rows Requested mix.
     * @param {boolean} [starting] Require an active user when starting a new test.
     * @returns {void}
     * @throws {Error} If any requested setting is invalid.
     */
    configure(rows, starting = false) {
        const checked = checkGroups(rows);
        if (starting && !checked.some(group => group.users)) throw new Error("Add at least one user to start.");
        this.groups = checked;
        this.revision++;
        if (this.phase === "Running" || this.phase === "Paused") this.syncVisitors();
    }

    /** Add and retire visitors, spreading new starts over at most five seconds.
     * @returns {void} */
    syncVisitors() {
        const retained = new Set();
        const now = performance.now();
        for (const group of this.groups) {
            for (let i = 1; i <= group.users; i++) {
                const name = group.id + "." + i;
                retained.add(name);
                const visitor = this.visitors.get(name);
                if (!visitor) {
                    const due = now + Math.random() * Math.min(5000, 60000 / group.pace);
                    this.visitors.set(name, {name, group, due, busy: false, lifetime: new AbortController(),
                        session: new Session(this.target), state: {ready: false, rasters: [], index: 0}});
                    continue;
                }
                if (visitor.group.query !== group.query || visitor.group.behavior !== group.behavior) {
                    visitor.state = {ready: visitor.state.ready, rasters: [], index: 0};
                }
                if (visitor.group.pace !== group.pace) {
                    const remaining = Math.max(0, visitor.due - now);
                    visitor.due = now + remaining * visitor.group.pace / group.pace;
                }
                visitor.group = group;
            }
        }
        for (const [name, visitor] of this.visitors) {
            if (!retained.has(name)) {
                retire(visitor);
                this.visitors.delete(name);
            }
        }
    }

    /**
     * Check application identity once before starting the first group. Record
     * the probe separately in the log. A stop during the probe wins.
     * @returns {Promise<void>} Completes when the site has been checked.
     */
    async start() {
        this.phase = "Checking";
        this.lastContact = performance.now();
        this.traffic = new Traffic(this.lastContact);
        this.message = "";
        this.version = "";
        this.consecutiveErrors = 0;
        const probe = new Session(this.target);
        const controller = new AbortController();
        this.probe = controller;
        const traffic = this.traffic;
        const read = traffic.begin("Check", this.lastContact);
        try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
            const health = await (await probe.request(read, signal, "/healthz")).json();
            if (health?.service !== "eolab" || health.status !== "ok" || typeof health.version !== "string") {
                throw new Error("The server did not return EOLab health information.");
            }
            controller.signal.throwIfAborted();
            this.version = health.version;
            traffic.finish(read, performance.now(), "ok", "EOLab ready");
            this.phase = "Running";
            this.syncVisitors();
        } catch (error) {
            if (controller.signal.aborted) {
                traffic.finish(read, performance.now(), "cancelled", "Check stopped");
            } else {
                this.phase = "Stopped";
                this.message = "Check the EOLab address and HTTPS certificate. " + error.message;
                traffic.finish(read, performance.now(), "failed", error.message);
            }
        } finally {
            probe.close();
        }
    }

    /** End the run and retain final measurements until the next start.
     * @param {string} [reason] Explanation when stopped automatically.
     * @returns {void} */
    stop(reason = "") {
        this.phase = "Stopped";
        this.message = reason;
        this.probe?.abort();
        for (const visitor of this.visitors.values()) retire(visitor);
        this.visitors.clear();
    }

    /**
     * Accept an explicit operator action. Status polling cannot start a run.
     * @param {{action:string,groups?:Group[],revision?:number}} command Panel request.
     * @returns {void}
     * @throws {Error} If a stale row edit, invalid transition or bad input is supplied.
     */
    control({action, groups, revision}) {
        this.lastContact = performance.now();
        if (action === "status") return;
        if (action === "stop") return this.stop();
        if (action === "apply" || action === "start") {
            if (revision !== this.revision) throw new Error("Another tab changed the groups. Reload to see them.");
            if (action === "start" && this.phase !== "Stopped") throw new Error("A test is already active.");
            this.configure(groups, action === "start");
            if (action === "start") void this.start();
        } else if (action === "pause" && this.phase === "Running") {
            this.phase = "Paused";
        } else if (action === "resume" && this.phase === "Paused") {
            this.consecutiveErrors = 0;
            this.message = "";
            this.phase = "Running";
            for (const visitor of this.visitors.values()) {
                visitor.due = Math.max(visitor.due, this.lastContact + Math.random() * 1000);
            }
        } else {
            throw new Error("That action is unavailable. Check the current test status.");
        }
    }

    /** Sample traffic and dispatch only due, idle users. Never replay missed ticks.
     * @returns {void} */
    tick() {
        const now = performance.now();
        if (this.phase === "Stopped") return;
        this.traffic.sample(now);
        if (now - this.lastContact > 90000) return this.stop("Stopped after 90 seconds without the control panel.");
        if (this.phase !== "Running") return;
        for (const visitor of this.visitors.values()) {
            if (!visitor.busy && now >= visitor.due) void this.step(visitor);
        }
    }

    /**
     * Make at most one request per user at a time. Count failed reads and
     * pause on a rate limit or sustained errors until the operator intervenes.
     * @param {Visitor} visitor Due session.
     * @returns {Promise<void>} Settles after accounting for the response or cancellation.
     */
    async step(visitor) {
        visitor.busy = true;
        const now = performance.now();
        visitor.due = now + 60000 / visitor.group.pace;
        const traffic = this.traffic;
        const read = traffic.begin(visitor.name, now);
        const timeout = AbortSignal.timeout(30000);
        const signal = AbortSignal.any([visitor.lifetime.signal, timeout]);
        try {
            const send = visitor.session.request.bind(visitor.session, read, signal);
            const result = await takeStep(visitor.state, visitor.group, send, signal);
            signal.throwIfAborted();
            traffic.finish(read, performance.now(), "ok", result);
            this.consecutiveErrors = 0;
        } catch (error) {
            if (visitor.lifetime.signal.aborted) {
                traffic.finish(read, performance.now(), "cancelled", "User stopped");
                return;
            }
            traffic.finish(read, performance.now(), "failed", timeout.aborted ? "Timed out after 30 s" : error.message);
            visitor.due = Math.max(visitor.due, performance.now() + 5000);
            this.consecutiveErrors++;
            if (read.status === 429 || this.consecutiveErrors >= 5) {
                this.phase = "Paused";
                this.message = read.status === 429 ? "Server rate limit reached. Wait before resuming at a lower rate."
                    : "Five consecutive requests failed. Check recent requests before resuming.";
            }
        } finally {
            visitor.busy = false;
        }
    }

    /** Return the panel's public view, excluding server responses and session cookies.
     * @returns {{site:string,address:string,port:number,version:string,groups:Group[],revision:number,
     * phase:string,message:string,users:number,traffic:ReturnType<Traffic["report"]>}} Current run. */
    report() {
        const {site, address, port} = this.target;
        return {site, address, port, version: this.version, groups: this.groups, revision: this.revision,
            phase: this.phase, message: this.message, users: this.visitors.size, traffic: this.traffic.report()};
    }
}

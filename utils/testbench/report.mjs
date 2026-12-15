/** Compare complete response-time distributions across the user mixes in a saved test. */
import {createReadStream, readdirSync} from "node:fs";
import {basename, join} from "node:path";
import {createInterface} from "node:readline";
import {recordingDirectory} from "./recording.mjs";

/** @typedef {{revision:number,fromMs:number,group:number,users:number,activity:string,
 * requestsPerUserPerMinute:number,rasterCount?:number,vectorCount?:number}} Load */
/** @typedef {{revision:number,users:number,path:string,action?:string,finished:number,failed:number,cancelled:number,
 * medianMs:number|null,p95Ms:number|null,maxMs:number|null}} Row */

/**
 * Calculate nearest-rank timings from whole-millisecond frequencies. Keep a
 * count for each distinct duration instead of holding every request in memory.
 * @param {Map<number,number>} counts Durations and their occurrence counts.
 * @param {number} finished Total completed requests including failures.
 * @returns {{medianMs:number|null,p95Ms:number|null,maxMs:number|null}} Null if all reads were cancelled.
 */
function timings(counts, finished) {
    let total = 0, medianMs = null, p95Ms = null, maxMs = null;
    for (const ms of [...counts.keys()].sort((a, b) => a - b)) {
        total += counts.get(ms);
        if (total >= Math.ceil(finished / 2)) medianMs ??= ms;
        if (total >= Math.ceil(finished * .95)) p95Ms ??= ms;
        maxMs = ms;
    }
    return {medianMs, p95Ms, maxMs};
}

/**
 * Report user settings, requested layer counts and timings offline. Attribute late completions
 * to the configuration that sent them. Separate map actions that share one
 * endpoint, such as opening, panning and zooming. Count cancellations separately.
 * @param {string} file Path to a published recording.
 * @returns {Promise<{loads:Load[],rows:Row[],reason:string,elapsedMs:number,started:number,failed:number,
 * cancelled:number,sent:number,received:number}>} Slowest routes first within each load change.
 * @throws {Error} If the file is missing, incomplete or inconsistent with its final counters.
 */
export async function summarize(file) {
    if (file.endsWith(".partial")) throw new Error("This recording has not finished saving.");
    /** @type {Load[]} */
    const loads = [];
    const users = new Map();
    const routes = new Map();
    let last, reason, started = 0, failed = 0, cancelled = 0, sent = 0, received = 0;
    const lines = createInterface({input: createReadStream(file, {encoding: "utf8"}), crlfDelay: Infinity});
    for await (const line of lines) {
        const event = JSON.parse(line);
        if (!last && event.type !== "start") throw new Error("Missing the start of the recording.");
        last = event;
        if (event.type === "configuration") {
            users.set(event.revision, event.users);
            for (const group of event.groups) {
                loads.push({revision: event.revision, fromMs: event.elapsedMs, group: group.id,
                    users: group.users, activity: group.behavior, requestsPerUserPerMinute: group.pace,
                    ...(group.behavior === "explore" && {rasterCount: group.rasterCount, vectorCount: group.vectorCount})});
            }
        }
        if (event.type === "stop") reason = event.reason;
        if (event.type !== "request") continue;
        const {revision, path, action, ms, outcome} = event;
        if (!users.has(revision)) throw new Error("A request is missing its user configuration.");
        const key = revision + " " + path + " " + (action ?? "");
        if (!routes.has(key)) {
            routes.set(key, {revision, users: event.user === "Check" ? 0 : users.get(revision), path,
                ...(action && {action}), finished: 0, failed: 0,
                cancelled: 0, counts: new Map()});
        }
        const row = routes.get(key);
        started++;
        sent += event.sent;
        received += event.received;
        if (outcome === "cancelled") {
            cancelled++;
            row.cancelled++;
            continue;
        }
        row.finished++;
        if (outcome === "failed") {
            failed++;
            row.failed++;
        }
        row.counts.set(ms, (row.counts.get(ms) ?? 0) + 1);
    }
    if (last?.type !== "end" || !reason || last.started !== started || last.finished !== started - cancelled ||
        last.failed !== failed || last.cancelled !== cancelled || last.sent !== sent || last.received !== received) {
        throw new Error("The recording is incomplete or its request totals do not match.");
    }
    const rows = Array.from(routes.values(), ({counts, ...row}) => ({...row, ...timings(counts, row.finished)}));
    rows.sort((a, b) => a.revision - b.revision || (b.p95Ms ?? -1) - (a.p95Ms ?? -1));
    return {loads, rows, reason, elapsedMs: last.elapsedMs, started, failed, cancelled, sent, received};
}

/** Locate the most recently started test with a published file.
 * @returns {string} Local recording path.
 * @throws {Error} If no completed recording is available. */
function latestRecording() {
    const name = readdirSync(recordingDirectory).filter(file => file.endsWith(".jsonl")).sort().at(-1);
    if (!name) throw new Error("Finish a test first or specify a saved recording.");
    return join(recordingDirectory, name);
}

if (import.meta.main) {
    try {
        const file = process.argv[2] ?? latestRecording();
        const {loads, rows, reason, elapsedMs, started, failed, cancelled, sent, received} = await summarize(file);
        console.log(basename(file));
        console.log(started, "requests ·", failed, "failed ·", cancelled, "cancelled ·", elapsedMs, "ms ·", reason);
        console.log(sent, "bytes sent ·", received, "bytes received");
        console.table(loads);
        console.table(rows);
    } catch (error) {
        console.error(error.code === "ENOENT" ? "No recording found. Finish a test or check the filename." : error.message);
        process.exitCode = 1;
    }
}

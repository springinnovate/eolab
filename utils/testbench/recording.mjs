/** Save one append-only testbench timeline, publishing it after the last read settles. */
import {createHmac, randomBytes, randomUUID} from "node:crypto";
import {createWriteStream, mkdirSync, openSync, renameSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

/** @typedef {import("./traffic.mjs").Traffic} Traffic */
/** @typedef {import("./activities.mjs").Group} Group */
/** @typedef {import("./traffic.mjs").Result} Result */

/** Store local data outside the app build, regardless of the launch directory. */
export const recordingDirectory = fileURLToPath(new URL("../../artifacts/testbench/", import.meta.url));

/** Write UTC timestamps and monotonic offsets for correlating one run with server logs.
 * A .partial file contains the available prefix until all records reach disk.
 */
export class Recording {
    #searchKey = randomBytes(32);
    state = "Recording";

    /**
     * Reserve a unique file before sending any traffic. The write stream flushes
     * before close, so only completed recordings acquire the .jsonl extension.
     * @param {string} directory Local output folder supplied by the host.
     * @param {number} startTime Monotonic milliseconds at the start of this run.
     * @param {boolean} secure Whether this run uses a private HTTPS deployment.
     * @throws {Error} If the local folder or recording cannot be created.
     */
    constructor(directory, startTime, secure) {
        this.startTime = startTime;
        const stamp = new Date().toISOString().replaceAll(":", "-");
        this.name = stamp + "-" + randomUUID() + ".jsonl";
        const filename = join(directory, this.name);
        const partial = filename + ".partial";
        mkdirSync(directory, {recursive: true, mode: 0o700});
        const fd = openSync(partial, "wx", 0o600);
        this.stream = createWriteStream(partial, {fd, flush: true});
        this.stream.on("error", () => { this.state = "Failed"; });
        /** Settles after publication or a write failure, including on shutdown.
         * @type {Promise<void>} */
        this.closed = new Promise(resolve => {
            this.stream.once("close", () => {
                if (this.state === "Saving") {
                    try {
                        renameSync(partial, filename);
                        this.state = "Saved";
                    } catch {
                        this.state = "Failed";
                    }
                }
                resolve();
            });
        });
        this.event("start", {target: secure ? "lan" : "loopback"}, startTime);
    }

    /**
     * Append an event without stalling a simulated user on disk I/O. Stop
     * recording if the disk falls more than 1 MiB behind the generator.
     * @param {string} type Timeline event name.
     * @param {object} fields Explicitly selected, non-sensitive event fields.
     * @param {number} [now] Monotonic event time in milliseconds.
     * @returns {void}
     */
    event(type, fields, now = performance.now()) {
        if (this.state === "Failed") return;
        const line = {type, time: new Date().toISOString(), elapsedMs: Math.round(now - this.startTime), ...fields};
        this.stream.write(JSON.stringify(line) + "\n");
        if (this.stream.writableLength > 1024 * 1024) {
            this.state = "Failed";
            this.stream.destroy();
        }
    }

    /**
     * Keep each applied mix and its requested layer counts. A search has a stable tag only within
     * this run. The random key and the operator's search text stay in memory.
     * @param {number} revision Configuration number captured on request dispatch.
     * @param {Group[]} groups Validated user counts and behavior.
     * @returns {void}
     */
    configure(revision, groups) {
        this.event("configuration", {
            revision, users: groups.reduce((count, group) => count + group.users, 0),
            groups: groups.map(({id, users, pace, behavior, query, rasterCount, vectorCount}) => ({
                id, users, pace, behavior, rasterCount, vectorCount,
                search: query ? createHmac("sha256", this.#searchKey).update(query).digest("hex").slice(0, 16) : null,
            })),
        });
    }

    /**
     * Save one read under its original configuration, even after Stop. Raw
     * exception messages can contain pieces of responses, so keep categories.
     * @param {Result} result Settled HTTP measurement.
     * @param {Traffic} traffic Counters belonging to this run.
     * @returns {void}
     */
    request(result, traffic) {
        const {revision, user, path, status, ms, sent, received, outcome, startedAt} = result;
        this.event("request", {
            revision, user, path, status, ms, sent, received, outcome, action: result.action,
            startedMs: Math.round(startedAt - this.startTime), failure: result.failure,
        });
        this.#finishIfDrained(traffic);
    }

    /**
     * Mark the reason for stopping immediately. Cancelled reads may still
     * contribute transferred bytes before the final totals can be written.
     * @param {string} reason Controlled stop reason, never an exception message.
     * @param {Traffic} traffic Counters belonging to this run.
     * @returns {void}
     */
    stop(reason, traffic) {
        if (this.state !== "Recording") return;
        this.state = "Saving";
        this.event("stop", {reason});
        this.#finishIfDrained(traffic);
    }

    /** Flush final totals once the last outstanding read has been accounted for.
     * @param {Traffic} traffic This recording's counters.
     * @returns {void} */
    #finishIfDrained(traffic) {
        if (this.state !== "Saving" || traffic.active.size) return;
        this.event("end", {...traffic.totals(), failed: traffic.all.failed, cancelled: traffic.cancelled});
        this.stream.end();
    }

    /** Expose only the generated filename and save status to the local panel.
     * @returns {{state:string,file:string}} Relative path for the operator. */
    report() {
        return {state: this.state, file: "artifacts/testbench/" + this.name + (this.state === "Saved" ? "" : ".partial")};
    }
}

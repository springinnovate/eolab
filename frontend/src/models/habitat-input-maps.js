/** Request and display session-owned Habitat input rasters through ordinary model jobs. */
import { describeModelProgress } from "../processing/presentation.js";
import { ACTIVE_JOB_STATES } from "../processing/jobs.js";

/** Track input-map requests independently of the editable fit and its reference sites. */
export class HabitatInputMaps {
    /** Connect model transport, shared job observation and the ordinary output map action.
     * @param {Object} dependencies Explicit transport and composition callbacks.
     * @param {Object} dependencies.api Model discovery and submission client.
     * @param {()=>string} dependencies.newId Generate a recoverable submission identity.
     * @param {(job:Object)=>void} dependencies.accept Observe the accepted run in ordinary history.
     * @param {(job:Object,file:Object)=>Promise<void>} dependencies.showOutput Display an owned result by artifact ID.
     * @param {(jobId:string,artifactId:string,file:Object)=>Object} dependencies.outputState Read map membership and display errors.
     * @param {()=>void} dependencies.render Refresh setup or run status.
     */
    constructor({api, newId, accept, showOutput, outputState, render}) {
        Object.assign(this, {api, newId, accept, showOutput, outputState, render});
        this.requests = new Map();
        this.pendingJobs = new Map();
    }

    /** Return progress or failure for the exact area, year, methods and band.
     * @param {Object} input Captured map inputs.
     * @return {{busy:boolean,onMap?:boolean,message:string,progress?:Object|null}|undefined} Current status when previously requested.
     */
    status(input) {
        const entry = this.requests.get(JSON.stringify(input));
        if (!entry?.file) return entry;
        const state = this.outputState(entry.job.jobId, entry.file.artifactId, entry.file);
        return {busy: entry.busy || state.busy, onMap: state.onMap, message: state.error || entry.message};
    }

    /** Prepare the requested raster, reusing an accepted job or uncertain submission on retry.
     * @param {Object} input Detached scientific input settings and Catalog selection.
     * @param {string} label Display name of the selected variable.
     * @return {Promise<void>} Completion of submission or display of an already available result.
     */
    async add(input, label) {
        const key = JSON.stringify(input);
        let entry = this.requests.get(key);
        if (entry?.busy) return;
        if (!entry || entry.file && Date.parse(entry.job.expiresAt) <= Date.now()) {
            entry = {requestId: this.newId(), utcOffsetMinutes: -new Date().getTimezoneOffset()};
            this.requests.set(key, entry);
        }
        entry.busy = true; entry.progress = null; entry.message = "Requesting input map…"; this.render();
        try {
            if (entry.file) {
                await this.display(entry);
                return;
            }
            const model = (await this.api.discoverModels()).find(value => value.id === "habitat-input-map");
            if (!model) throw new Error("Input maps are unavailable on this server.");
            const job = await this.api.submitModelRun({requestId: entry.requestId, utcOffsetMinutes: entry.utcOffsetMinutes,
                model: {id: model.id, version: model.version, definitionSha256: model.definitionSha256},
                inputs: {variable: input}, parameters: {}, label: `${label} (${input.year})`.slice(0, 80)});
            this.pendingJobs.set(job.jobId, entry);
            this.accept(job);
        } catch (error) {
            entry.busy = false; entry.message = error.message; this.render();
        }
    }

    /** Apply an authoritative job snapshot and add the selected file as soon as it is ready.
     * @param {Object} job Ordinary Processing run snapshot.
     * @return {void}
     */
    observe(job) {
        const entry = this.pendingJobs.get(job.jobId);
        if (!entry) {
            if (job.status === "deleted" || job.status === "expired") {
                for (const [key, record] of this.requests)
                    if (record.job?.jobId === job.jobId) this.requests.delete(key);
            }
            return;
        }
        if (ACTIVE_JOB_STATES.has(job.status)) {
            entry.progress = job.progress;
            entry.message = describeModelProgress(job);
            return;
        }
        entry.progress = null;
        this.pendingJobs.delete(job.jobId);
        const file = job.artifacts?.files.find(value => value.name === "input_map");
        if (file && job.artifacts.availability === "available") {
            Object.assign(entry, {job, file});
            void this.display(entry);
        } else {
            entry.busy = false; entry.requestId = this.newId();
            entry.message = job.error?.detail || job.error?.message || "Input map unavailable. Try preparing it again.";
        }
    }

    /** Display a completed GeoTIFF and retain its job for a display retry.
     * @param {Object} entry Requested input with an available run and published artifact.
     * @return {Promise<void>} Completion after map composition handles the file.
     */
    async display(entry) {
        try {
            entry.message = "Adding raster to map…"; this.render();
            await this.showOutput(entry.job, entry.file);
            entry.message = "Input map ready in Runs.";
        } catch (error) {
            entry.message = error.message;
        } finally {
            entry.busy = false; this.render();
        }
    }
}

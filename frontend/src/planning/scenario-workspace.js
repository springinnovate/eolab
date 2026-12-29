/** Coordinate private parcel decisions with injected source reads and map presentation. */

/**
 * @typedef {import("./api.js").ParcelId} ParcelId
 * @typedef {import("./api.js").Scenario} Scenario
 * @typedef {{bounds:number[],position:number[]}} ParcelFocus
 * @typedef {{id:ParcelId,properties:Record<string,string|null>,focus?:ParcelFocus|null}} ParcelRow
 * @typedef {{rows:ParcelRow[],offset:number,nextOffset:number|null}} ParcelPage
 * @typedef {{offset?:number,limit?:number,locate?:ParcelId|number[]}} ParcelQuery
 * @typedef {{version:string,read:(query:ParcelQuery,signal:AbortSignal)=>Promise<ParcelPage>}} ParcelSource
 * @typedef {{parcelId:ParcelId,interventionId:string}} Assignment
 * @typedef {(name:string, finish:(position:number[]|null)=>void)=>(()=>void)|null} RequestParcelPick Request one WGS84 map click for a scenario. A cancelled request receives null.
 * @typedef {{tool:import("./api.js").PlanningRecord|null,scenarios:Scenario[],scenario:Scenario|null,
 * assignments:Map<string,Assignment>,excluded:Set<string>,page:ParcelPage,selected:ParcelRow|null,
 * choice:string|null,busy:boolean,saving:boolean,error:string,message:string,pickMessage:string}} ScenarioState
 */

const PAGE_SIZE = 25;

/** Provide the participant workspace with one selected parcel and one pending decision. */
export class ScenarioWorkspace {
    /** Connect the workspace to the Planning API and composition-supplied map capabilities.
     * @param {Object} options Workspace dependencies.
     * @param {import("./api.js").PlanningApiClient} options.api Scenario persistence.
     * @param {import("./scenario-view.js").ScenarioView} options.view Participant controls.
     * @param {(layers:Object[],current:()=>boolean,toolId:string)=>Promise<Object[]>} options.restoreLayers Reopen this tool’s ordinary map layers.
     * @param {(key:string,idField:string)=>ParcelSource|null} options.getSource Read live filtered parcels.
     * @param {(focus:ParcelFocus,label:string,zoom:boolean)=>()=>void} options.showLocation Present one parcel on the map.
     * @param {RequestParcelPick} options.requestParcelPick Ask the map for one click, or receive null while the map is unavailable.
     */
    constructor({api, view, restoreLayers, getSource, showLocation, requestParcelPick}) {
        Object.assign(this, {api, view, restoreLayers, getSource, showLocation, requestParcelPick});
        /** @type {ScenarioState} Original parcel and acknowledged owner-specific choices. */
        this.state = {tool:null, scenarios:[], scenario:null, assignments:new Map(), excluded:new Set(),
            page:{rows:[],offset:0,nextOffset:null}, selected:null, choice:null, busy:false, saving:false, error:"", message:"", pickMessage:""};
        this.key = null;
        this.version = null;
        this.active = false;
        this.abort = null;
        this.removeMarker = null;
        /** @type {(()=>void)|null} Cancel this scenario's pending map click. */
        this.cancelMapPick = null;
        view.bind(this);
    }

    /** Whether changing parcels would discard an unsaved intervention. @return {boolean} */
    get dirty() {
        const {selected, assignments, choice} = this.state;
        return !!selected && (assignments.get(selected.id.value)?.interventionId ?? null) !== choice;
    }

    /** Render the participant controls and synchronize the selected parcel's map label.
     * @param {boolean} [zoom=false] Fit the newly selected parcel. @return {void}
     */
    render(zoom = false) {
        const {selected, assignments, tool, excluded} = this.state;
        this.view.render(this.state, this.dirty, !!this.cancelMapPick);
        const assignment = selected && assignments.get(selected.id.value);
        const intervention = tool?.interventions.find(item => item.id === assignment?.interventionId);
        const name = intervention?.label.toLowerCase() === "unassigned" ? `Intervention “${intervention.label}”` :
            intervention?.label ?? "Unassigned";
        const label = selected ? `${selected.id.value} · ${name}` : "";
        const focus = this.active && selected && !excluded.has(selected.id.value) ? selected.focus : null;
        const signature = JSON.stringify([focus, label]);
        if (signature === this.markerSignature && !zoom) return;
        this.removeMarker?.();
        this.removeMarker = focus ? this.showLocation(focus, label, zoom) : null;
        this.markerSignature = signature;
    }

    /** Stop displaying parcel results when the user leaves the participant workspace.
     * @param {boolean} active Whether participant controls are foreground. @return {void}
     */
    setActive(active) {
        this.active = active;
        this.render();
        if (active) this.sourcesChanged();
    }

    /** Start a cancellable workspace read and retire the previous one.
     * @param {(signal:AbortSignal)=>Promise<void>} action Apply only current results.
     * @return {Promise<void>} Settled operation and rendered status.
     */
    async read(action) {
        this.cancelMapPick?.();
        this.abort?.abort();
        const request = new AbortController();
        this.abort = request;
        this.state.busy = true;
        this.state.pickMessage = "";
        this.state.error = "";
        this.render();
        try { await action(request.signal); }
        catch (error) { if (!request.signal.aborted) this.state.error = error.message; }
        finally {
            if (this.abort === request) { this.state.busy = false; this.render(); }
        }
    }

    /** Open a shared definition and its private scenarios, restoring each saved layer once.
     * @param {string} toolId Shared tool identity. @return {Promise<void>}
     */
    async open(toolId) {
        if (this.state.saving) return;
        this.key = null;
        this.version = null;
        Object.assign(this.state, {tool:null, scenario:null, scenarios:[], selected:null, choice:null, assignments:new Map(),
            excluded:new Set(), page:{rows:[],offset:0,nextOffset:null}, message:""});
        await this.read(async signal => {
            const tool = await this.api.definition(toolId, signal);
            signal.throwIfAborted();
            const layers = await this.restoreLayers(tool.layers, () => !signal.aborted, tool.id);
            signal.throwIfAborted();
            const parcelLayer = layers.find(layer => layer.id === tool.parcelLayerId);
            const unavailable = layers.find(layer => !layer.key);
            if (unavailable || !parcelLayer?.key) throw new Error(unavailable?.error || "Could not open the planning layers. Reopen this tool to retry.");
            const scenarios = await this.api.scenarios(tool.id, signal);
            signal.throwIfAborted();
            this.key = parcelLayer.key;
            this.state.tool = tool;
            this.state.scenarios = scenarios;
        });
    }

    /** Cancel source reads and remove the temporary map selection on teardown. @return {void} */
    destroy() {
        this.cancelMapPick?.();
        this.abort?.abort();
        this.active = false;
        this.removeMarker?.();
        this.removeMarker = null;
    }

    /** Create an independent private scenario and start browsing its parcels.
     * @param {string} name Participant's chosen scenario name. @return {Promise<void>}
     */
    async create(name) {
        if (!name.trim() || !this.canNavigate() || !this.state.tool) return;
        this.cancelMapPick?.();
        this.state.saving = true;
        this.state.error = "";
        this.render();
        let scenario;
        try {
            scenario = await this.api.createScenario(this.state.tool, name.trim());
            this.state.scenarios.push(scenario);
        } catch (error) { this.state.error = error.message; }
        finally { this.state.saving = false; this.render(); }
        if (scenario) await this.chooseScenario(scenario.id);
    }

    /** Open the selected scenario's saved decisions at its current revision.
     * @param {string} id Owned scenario identifier. @return {Promise<void>}
     */
    async chooseScenario(id) {
        if (!this.canNavigate()) return;
        const tool = this.state.tool;
        await this.read(async signal => {
            const scenarios = await this.api.scenarios(tool.id, signal);
            signal.throwIfAborted();
            const scenario = scenarios.find(item => item.id === id);
            if (!scenario || scenario.toolRevision !== tool.revision) throw new Error("The tool or scenario changed. Reopen the planning tool to continue.");
            const assignments = await this.api.assignments(scenario, signal);
            const source = this.getSource(this.key, tool.parcelIdField);
            if (!source) throw new Error("The parcel layer is unavailable. Reopen the planning tool.");
            const page = await source.read({offset:0,limit:PAGE_SIZE}, signal);
            signal.throwIfAborted();
            this.version = source.version;
            Object.assign(this.state, {scenario, scenarios, assignments, page, selected:null, choice:null, excluded:new Set(), message:""});
        });
    }

    /** Permit switching parcels after a pending change is saved or discarded. @return {boolean} */
    canNavigate() {
        if (this.state.saving) return false;
        if (!this.dirty) return true;
        this.state.error = "Save or discard the intervention change before choosing another parcel or scenario.";
        this.render();
        return false;
    }

    /** Show another page from the current source, preserving the intervention editor.
     * @param {number} offset Offset among filtered originals. @return {Promise<void>}
     */
    async page(offset) {
        if (!this.state.scenario || !this.canNavigate()) return;
        await this.read(async signal => {
            const source = this.source();
            const page = await source.read({offset,limit:PAGE_SIZE}, signal);
            signal.throwIfAborted();
            this.state.page = page;
        });
    }

    /** Return current live parcel access or explain why it is unavailable.
     * @return {ParcelSource} Applied source and its reads. @throws {Error} When removed.
     */
    source() {
        const source = this.getSource(this.key, this.state.tool.parcelIdField);
        if (!source) throw new Error("The parcel layer is unavailable. Reopen the planning tool to restore it.");
        return source;
    }

    /** Recheck visible rows and the retained selection when live parcel filters change.
     * @return {void}
     */
    sourcesChanged() {
        if ((!this.active && !this.cancelMapPick) || !this.state.scenario || this.state.saving) return;
        const source = this.getSource(this.key, this.state.tool.parcelIdField);
        const version = source?.version ?? null;
        if (version === this.version) return;
        this.version = version;
        const selected = this.state.selected;
        const choice = this.state.choice;
        this.state.page = {rows:[],offset:0,nextOffset:null};
        this.state.excluded.clear();
        if (selected) this.state.selected = {...selected, focus:null};
        void this.read(async signal => {
            if (!source) throw new Error("The parcel layer was removed. Reopen the tool to restore it.");
            const page = await source.read({offset:0,limit:PAGE_SIZE}, signal);
            signal.throwIfAborted();
            this.state.page = page;
            if (selected) {
                await this.locate(source, selected.id, signal, false);
                this.state.choice = choice;
            }
        });
    }

    /** Request one map click for the open scenario, or cancel it without changing the selected parcel.
     * @return {void}
     */
    toggleMapPick() {
        if (this.cancelMapPick) {
            this.cancelMapPick();
            return;
        }
        const {scenario, tool, busy} = this.state;
        if (!this.active || !scenario || busy || !this.canNavigate()) return;
        this.state.pickMessage = "";
        if (!this.getSource(this.key, tool.parcelIdField)) {
            this.state.error = "The parcel layer is unavailable. Reopen the planning tool.";
        } else {
            this.cancelMapPick = this.requestParcelPick(scenario.name, position => {
                this.cancelMapPick = null;
                if (position) return this.select(position);
                this.render();
            });
            this.state.error = this.cancelMapPick ? "" : "Finish editing on the map or exit Heat map mode to select a parcel.";
        }
        this.render();
    }

    /** Select the same original parcel from the list, a map click, or a saved assignment.
     * @param {import("./api.js").ParcelId|number[]} target Typed ID or WGS84 position. @return {Promise<void>}
     */
    async select(target) {
        if (!this.state.scenario || !this.canNavigate()) return;
        await this.read(signal => this.locate(this.source(), target, signal, !Array.isArray(target)));
    }

    /** Find the selected ID on the authoritative paginated roster and update the editor.
     * @param {ParcelSource} source Current filtered reader. @param {ParcelId|number[]} target Parcel ID or click.
     * @param {AbortSignal} signal Cancellation. @param {boolean} zoom Fit the selected bounds.
     * @return {Promise<void>}
     */
    async locate(source, target, signal, zoom) {
        const {rows, offset} = await source.read({locate:target}, signal);
        signal.throwIfAborted();
        let row = rows[0];
        if (!row && Array.isArray(target)) {
            this.state.message = "";
            this.state.pickMessage = "No parcel at that location.";
            return;
        }
        if (!row) {
            row = {id:target,properties:{},focus:null};
            this.state.excluded.add(target.value);
            this.state.message = "This parcel is outside the current layer filter or was removed.";
        } else {
            this.state.excluded.delete(row.id.value);
            if (!this.state.page.rows.some(item => item.id.value === row.id.value)) {
                const page = await source.read({offset: Math.floor(offset / PAGE_SIZE) * PAGE_SIZE, limit:PAGE_SIZE}, signal);
                signal.throwIfAborted();
                this.state.page = page;
            }
            this.state.message = row.focus ? "" : "This parcel has no map location.";
        }
        this.state.selected = row;
        this.state.choice = this.state.assignments.get(row.id.value)?.interventionId ?? null;
        this.render(zoom);
    }

    /** Change the pending intervention for the selected parcel.
     * @param {string|null} choice Intervention identity or clear. @return {void}
     */
    edit(choice) {
        if (this.state.saving || !this.state.selected) return;
        this.cancelMapPick?.();
        this.state.choice = choice;
        this.state.pickMessage = "";
        this.state.error = "";
        this.state.message = "";
        this.render();
    }

    /** Discard the unsaved choice and restore the last saved intervention. @return {void} */
    discard() { this.edit(this.state.assignments.get(this.state.selected?.id.value)?.interventionId ?? null); }

    /** Save the participant's chosen intervention and update both list and map labels.
     * @return {Promise<void>} Settled save; failed edits stay in the editor.
     */
    async save() {
        if (this.state.busy || this.state.saving || !this.dirty) return;
        const {scenario, tool, selected, choice} = this.state;
        this.state.saving = true;
        this.state.error = "";
        this.render();
        try {
            const saved = await this.api.assign(scenario, tool.revision, selected.id, choice);
            this.state.scenario = saved;
            this.state.scenarios = this.state.scenarios.map(item => item.id === saved.id ? saved : item);
            if (choice === null) this.state.assignments.delete(selected.id.value);
            else this.state.assignments.set(selected.id.value, {parcelId:selected.id,interventionId:choice});
            this.state.message = choice === null ? "Intervention cleared." :
                `Saved intervention “${tool.interventions.find(item => item.id === choice).label}”.`;
        } catch (error) { this.state.error = error.status === 409 ?
            `${error.message} Your change is unsaved. Discard it and reopen the scenario to load the current revision.` : error.message; }
        finally { this.state.saving = false; this.render(); this.sourcesChanged(); }
    }
}

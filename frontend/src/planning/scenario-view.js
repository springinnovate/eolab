/** Present participant scenario choices, filtered parcels and one intervention editor. */

/** Render the participant’s scenario, paginated parcel roster and single intervention editor. */
export class ScenarioView {
    /** Build accessible controls in the existing Planning panel.
     * @param {import("./view.js").PlanningView} owner Planning panel and element factory.
     * @param {()=>void} leave Return to the tool library. */
    constructor(owner, leave) {
        this.owner = owner;
        const el = (tag, text) => owner.element(tag, text);
        this.root = el("section");
        this.root.className = "planning-form scenario-form";
        this.root.hidden = true;
        this.back = owner.button("Your planning tools", () => { if (this.workspace.canNavigate()) leave(); });
        this.back.className = "task-back";
        this.back.hidden = true;
        this.name = el("input"); this.name.type = "text"; this.name.maxLength = 160;
        this.create = owner.button("Create scenario", () => { void this.workspace.create(this.name.value); });
        this.scenarios = el("select");
        this.open = owner.button("Open scenario", () => { void this.workspace.chooseScenario(this.scenarios.value); });
        this.pick = owner.element("div", "", "planning-map-pick");
        this.pickButton = owner.button("Select parcel on map", () => this.workspace.toggleMapPick());
        this.pickFeedback = owner.element("p", "", "planning-help");
        this.pickFeedback.id = "scenario-pick-feedback";
        this.pickFeedback.setAttribute("role", "status");
        this.pickButton.setAttribute("aria-describedby", this.pickFeedback.id);
        this.pick.append(this.pickButton, this.pickFeedback);
        this.parcels = el("select"); this.parcels.size = 6;
        this.parcels.addEventListener("change", () => {
            const row = this.workspace.state.page.rows[this.parcels.selectedIndex];
            if (row) void this.workspace.select(row.id);
        });
        this.previous = owner.button("Previous parcels", () => { void this.workspace.page(Math.max(0, this.workspace.state.page.offset - 25)); });
        this.next = owner.button("Next parcels", () => { void this.workspace.page(this.workspace.state.page.nextOffset); });
        this.pagination = el("p");
        this.assigned = el("select");
        this.locate = owner.button("Open", () => {
            const item = this.workspace.state.assignments.get(this.assigned.value);
            if (item) void this.workspace.select(item.parcelId);
        });
        this.locate.setAttribute("aria-label", "Open assigned parcel");
        this.selection = el("legend");
        this.choice = el("select");
        this.choice.addEventListener("change", () => this.workspace.edit(this.choice.value || null));
        this.save = owner.button("Save intervention", () => { void this.workspace.save(); });
        this.discard = owner.button("Discard change", () => this.workspace.discard());
        this.save.classList.add("scenario-save");
        this.status = owner.element("p", "", "scenario-feedback"); this.status.setAttribute("role", "status");
        this.error = el("p"); this.error.className = "planning-error"; this.error.setAttribute("role", "alert");
        this.switcher = el("details"); this.switcher.open = true;
        this.summary = el("summary", "Scenario ");
        this.current = el("strong"); this.current.id = "scenario-current";
        this.summary.append(this.current);
        const scenarios = owner.element("div", "", "scenario-switch");
        scenarios.append(owner.field("scenario-list", "Your saved scenarios", this.scenarios), this.open,
            owner.field("scenario-name", "New scenario name", this.name), this.create);
        this.switcher.append(this.summary, scenarios);
        this.editor = el("fieldset");
        this.editor.setAttribute("aria-describedby", this.current.id);
        this.editor.append(this.selection, owner.field("scenario-intervention", "Intervention", this.choice), this.save, this.discard);
        this.roster = owner.element("section", "", "scenario-selection");
        this.roster.append(this.pick, this.editor);
        const roster = owner.field("scenario-parcels", "Filtered parcels", this.parcels);
        roster.classList.add("scenario-parcels");
        this.count = el("span");
        roster.children[0].append(this.count);
        this.pages = owner.element("div", "", "scenario-pages");
        this.pages.append(this.previous, this.next);
        const assigned = owner.element("div", "", "scenario-assignments");
        assigned.append(owner.field("scenario-assigned", "Saved parcel assignments", this.assigned), this.locate);
        this.lists = el("section");
        this.lists.append(roster, this.pagination, this.pages, assigned);
        this.root.append(this.switcher, this.roster, this.status, this.error, this.lists);
        owner.panel.append(this.root);
    }

    /** Bind controls to the participant workspace. @param {import("./scenario-workspace.js").ScenarioWorkspace} workspace Owner. @return {void} */
    bind(workspace) { this.workspace = workspace; }

    /** Preserve focus and selection while updating a select's actual rows.
     * @param {HTMLSelectElement} select Existing control.
     * @param {{value:string,label:string,title?:string}[]} entries Ordered choices with optional intervention detail.
     * @param {string|null} value Selected value, or null to retain it. @return {void}
     */
    options(select, entries, value) {
        const previous = value ?? select.value;
        const signature = JSON.stringify(entries);
        if (signature !== select.dataset.options) {
            select.replaceChildren(...entries.map(entry => {
                const option = this.owner.element("option", entry.label);
                option.value = entry.value;
                option.title = entry.title ?? entry.label;
                return option;
            }));
            select.dataset.options = signature;
        }
        select.value = previous;
        if (select.selectedIndex < 0 && value === null && entries.length) select.selectedIndex = 0;
    }

    /** Present persisted assignment labels, editable draft and current filter scope.
     * @param {import("./scenario-workspace.js").ScenarioState} state Participant-owned workspace state. @param {boolean} dirty Whether Save changes the scenario.
     * @param {boolean} picking Whether the map is waiting for a click for this scenario.
     * @return {void}
     */
    render(state, dirty, picking) {
        const {tool, scenarios, scenario, page, selected, assignments, excluded, busy, saving} = state;
        const blocked = busy || saving;
        this.root.setAttribute("aria-busy", String(blocked));
        if (!this.root.hidden && tool) {
            this.owner.heading.textContent = tool.title;
            this.owner.onContext?.({source: scenario?.name ?? tool.title, scope: selected ? "Parcel " + selected.id.value : ""});
        }
        this.back.disabled = saving;
        this.create.disabled = this.name.disabled = !tool || blocked;
        this.open.disabled = this.scenarios.disabled = !scenarios.length || blocked;
        this.options(this.scenarios, scenarios.map(item => ({value:item.id,label:item.name})), null);
        this.summary.hidden = this.roster.hidden = this.lists.hidden = !scenario;
        if (this.openScenarioId !== scenario?.id) {
            if (scenario) { this.scenarios.value = scenario.id; this.name.value = ""; }
            this.switcher.open = !scenario;
            this.openScenarioId = scenario?.id;
            // The create/open action lost focus when disabled and is now inside a closed disclosure.
            if (scenario && !this.root.hidden && this.owner.document.activeElement === this.owner.document.body) {
                this.summary.focus();
            }
        }
        this.current.textContent = scenario?.name ?? "";
        this.pickButton.textContent = picking ? "Cancel parcel selection" : "Select parcel on map";
        this.pickButton.disabled = blocked || dirty;
        if (this.pickFeedback.textContent !== state.pickMessage) {
            this.pickFeedback.textContent = state.pickMessage;
            if (state.pickMessage && !this.root.hidden) this.pick.scrollIntoView({block: "nearest"});
        }
        const labels = new Map(tool?.interventions.map(item => [item.id, `Intervention “${item.label}”`]) ?? []);
        const shortLabels = new Map(tool?.interventions.map(({id, label}) =>
            [id, label.toLowerCase() === "unassigned" ? labels.get(id) : label]) ?? []);
        /** Keep a readable row in the narrow panel and the full intervention description on hover.
         * @param {string} value Parcel ID as stored by the tool.
         * @param {string} [name] Parcel name, if supplied by the source.
         * @return {{value:string,label:string,title:string}} Saved assignment or unassigned parcel.
         */
        const parcelOption = (value, name) => {
            const intervention = assignments.get(value)?.interventionId;
            const subject = name ? `${name} · ${value}` : value;
            const scope = excluded.has(value) ? " · Outside current filter" : "";
            return {value, label: `${subject} · ${shortLabels.get(intervention) ?? "Unassigned"}${scope}`,
                title: `${subject} · ${labels.get(intervention) ?? "Unassigned"}${scope}`};
        };
        this.options(this.parcels, page.rows.map(row => parcelOption(row.id.value, row.properties?.name)), selected?.id.value ?? "");
        this.parcels.disabled = blocked || !page.rows.length;
        this.pagination.textContent = page.rows.length ? `Parcels ${page.offset + 1}–${page.offset + page.rows.length}` : "No parcels in the current filter.";
        const singlePage = page.offset === 0 && page.nextOffset === null;
        this.pages.hidden = singlePage;
        this.pagination.hidden = singlePage && page.rows.length > 0;
        this.count.textContent = this.pagination.hidden ? String(page.rows.length) : "";
        this.previous.disabled = blocked || page.offset === 0;
        this.next.disabled = blocked || page.nextOffset === null;
        this.options(this.assigned, assignments.size ? [...assignments.keys()].map(id => parcelOption(id)) :
            [{value:"", label:"None saved"}], null);
        this.assigned.disabled = this.locate.disabled = blocked || !assignments.size;
        this.editor.hidden = !selected;
        const parcel = selected?.properties?.name ? `${selected.properties.name} · ${selected.id.value}` :
            selected ? `Parcel ${selected.id.value}` : "";
        this.selection.textContent = selected && excluded.has(selected.id.value) ? `${parcel} · Outside current filter` : parcel;
        const assigned = selected && assignments.has(selected.id.value);
        this.options(this.choice, [{value:"",label:assigned ? "Clear intervention" : "No intervention"},
            ...(tool?.interventions ?? []).map(item => ({value:item.id,label:`Assign “${item.label}”`}))], state.choice ?? "");
        this.save.textContent = dirty && state.choice === null ? "Clear intervention" : "Save intervention";
        this.choice.disabled = blocked;
        this.save.disabled = this.discard.disabled = blocked || !dirty;
        this.error.textContent = state.error; this.error.hidden = !state.error;
        this.status.classList.toggle("scenario-unsaved", dirty && !blocked);
        this.status.textContent = saving ? "Saving…" : busy ? "Loading…" : dirty ? "Unsaved change" : state.message;
    }
}

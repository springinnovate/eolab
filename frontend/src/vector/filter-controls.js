/** Focused, debounced vector filter editor; composition supplies map actions. */

import {
    EMPTY_VECTOR_FILTER, MAX_VECTOR_FILTER_RULES, normalizeVectorFilter,
    vectorFilterFieldKind, vectorFilterOperators, vectorFilterSummary,
} from "./filter.js";
import { viewFilter } from "../selected-area.js";
import { getVectorFieldValues, getVectorFilterExtent } from "./api.js";
import { VectorFilterValuePicker } from "./filter-value-picker.js";

/**
 * Present feedback at the control that requested a filtered map extent.
 * @callback FilterZoomFeedback
 * @param {string} message Current progress, result or reason the map stayed in place.
 * @param {(()=>void)|null} cancel Cancel this lookup while it is pending.
 * @return {void}
 */

/** Own a rule-builder panel without reaching into style or inspection peers. */
export class VectorFilterControls {
    /**
     * Bind a dedicated non-modal vector Filter panel.
     * @param {Object} options Panel dependencies.
     * @param {(key:string)=>(Object & {source?:import("./api.js").VectorFieldValueSource,appliedFilter?:Object,
     * visible?:boolean,getFilteredExtent?:()=>Awaited<ReturnType<typeof getVectorFilterExtent>>})|null} options.getTarget
     * Current view and filter. Drawings supply their local extent and server-backed vectors supply their source identity.
     * @param {Object} options.inspection Neutral dock presentation.
     * @param {HTMLElement|null} [options.host=null] Inline container; keeps editing in the caller's panel.
     * @param {Document} [options.documentContext=document] Owning document.
     * @param {Function} [options.setTimer] Debounce scheduler.
     * @param {Function} [options.clearTimer] Debounce canceller.
     * @param {typeof getVectorFieldValues} [options.loadValues=getVectorFieldValues] Prepared-value lookup; targets with a path-free source enable suggestions.
     * @param {typeof getVectorFilterExtent} [options.loadExtent=getVectorFilterExtent] Original-source extent API.
     * @param {((bbox:[number,number,number,number])=>void)|null} [options.onZoom=null] Composition-owned padded map fit; only map editors offer zoom.
     * @param {((key:string)=>Array<{id:string,label:string,count?:string}>)|null} [options.getPolygonLayers=null] Eligible polygon views, including hidden views, for this target.
     * @param {(()=>Promise<string|null>)|null} [options.drawPolygon=null] Draw and save a polygon, returning its view ID or null on cancellation.
     */
    constructor({ getTarget, inspection, host = null, documentContext = document,
        setTimer = (handler, delay) => globalThis.setTimeout(handler, delay),
        clearTimer = (timer) => globalThis.clearTimeout(timer), loadValues = getVectorFieldValues,
        loadExtent = getVectorFilterExtent, onZoom = null, getPolygonLayers = null, drawPolygon = null }) {
        this.document = documentContext;
        this.getTarget = getTarget;
        this.inspection = inspection;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.host = host;
        this.loadValues = loadValues;
        this.loadExtent = loadExtent;
        this.onZoom = onZoom;
        this.getPolygonLayers = getPolygonLayers;
        this.drawPolygon = drawPolygon;
        this.zoomRequest = null;
        this.valuePickers = [];
        const template = documentContext.querySelector("#vector-filter-panel");
        this.root = host ? template.cloneNode(true) : template;
        const controls = {title: "vector-filter-title", rules: "vector-filter-rules", enabled: "vector-filter-enabled",
            match: "vector-filter-match", status: "vector-filter-status", applied: "vector-filter-applied",
            count: "vector-filter-count", zoomButton: "vector-filter-zoom", cancelZoomButton: "vector-filter-zoom-cancel",
            zoomStatus: "vector-filter-zoom-status", add: "vector-filter-add", clear: "vector-filter-clear",
            closeButton: host ? "close-vector-filter" : "close-map-vector-filter", applyButton: "vector-filter-apply", cancelButton: "vector-filter-cancel", help: "vector-filter-help"};
        for (const [name, id] of Object.entries(controls)) {
            this[name] = host ? this.root.querySelector(`#${id}`) : documentContext.querySelector(`#${id}`);
            if (host) this[name].id = `${host.id}-${name}`;
        }
        if (host) {
            this.root.id = `${host.id}-panel`; this.root.className = "vector-filter-inline";
            // The setup host controls visibility independently of the map panel we cloned.
            this.root.removeAttribute("aria-hidden");
            this.root.setAttribute("role", "group"); this.root.removeAttribute("aria-labelledby");
            this.root.setAttribute("aria-label", "Filter features");
            this.closeButton.hidden = false;
            this.title.hidden = this.applied.hidden = this.count.hidden = true;
            host.replaceChildren(this.root);
        }
        this.attempt = 0;
        this.key = null;
        this.timer = null;
        this.generation = 0;
        this.listeners = [];
        this.conditionChoices = null;
        if (getPolygonLayers) {
            this.conditionChoices = documentContext.createElement("div");
            this.conditionChoices.className = "vector-filter-condition-choices";
            this.conditionChoices.hidden = true;
            this.conditionChoices.id = `${this.add.id}-choices`;
            this.add.setAttribute("aria-controls", this.conditionChoices.id);
            this.add.setAttribute("aria-expanded", "false");
            this.add.parentElement?.insertBefore(this.conditionChoices, this.add.nextSibling);
            for (const [label, spatial] of [["Field value", false], ["Intersects layer", true]]) {
                const button = documentContext.createElement("button");
                button.type = "button"; button.className = "secondary-button"; button.textContent = label;
                this.#listen(button, "click", () => this.#addCondition(spatial));
                this.conditionChoices.append(button);
            }
        }
        this.#listen(this.enabled, "change", () => { this.draft.enabled = this.enabled.checked; this.#changed(); });
        this.#listen(this.match, "change", () => { this.draft.match = this.match.value; this.#changed(); });
        this.#listen(this.add, "click", () => {
            if (!this.conditionChoices) { this.#addCondition(false); return; }
            this.conditionChoices.hidden = !this.conditionChoices.hidden;
            this.add.setAttribute("aria-expanded", String(!this.conditionChoices.hidden));
            if (!this.conditionChoices.hidden) this.conditionChoices.querySelector("button:not(:disabled)")?.focus();
        });
        this.#listen(this.clear, "click", () => {
            this.draft = structuredClone(EMPTY_VECTOR_FILTER);
            this.#renderDraft(); this.#changed(true);
        });
        this.zoomButton.hidden = true;
        this.cancelZoomButton.hidden = true;
        /** @type {FilterZoomFeedback} Show progress and cancellation in the filter editor. */
        this.reportEditorZoom = (message, cancel) => {
            this.zoomStatus.textContent = message;
            this.cancelZoomButton.hidden = !cancel;
            this.zoomButton.setAttribute("aria-busy", String(Boolean(cancel)));
        };
        this.#listen(this.zoomButton, "click", () => { void this.zoomToFilteredFeatures(this.key); });
        this.#listen(this.cancelZoomButton, "click", () => {
            this.cancelZoom("Zoom cancelled."); this.zoomButton.focus();
        });
        this.#listen(this.closeButton, "click", () => this.close({ focusOpener: Boolean(this.host) }));
        this.#listen(this.applyButton, "click", () => { this.#cancelTimer(); void this.#apply(); });
        this.#listen(this.cancelButton, "click", () => {
            this.attempt++;
            this.action?.cancel();
            this.cancelButton.hidden = true;
            this.applyButton.disabled = false;
            this.status.textContent = "Selection cancelled. Edit the conditions or apply again.";
        });
        this.#listen(this.root, "keydown", (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault(); event.stopPropagation(); this.close();
        });
    }

    /**
     * Resume the layer's draft or open its current filter and focus the first visible control.
     * @param {string} key Layer or composed analysis-target identity.
     * @param {Object|null} [action=null] Explicit analysis action supplied by composition.
     * @param {(filter:Object,isCurrent:()=>boolean)=>Promise<Object|null>} action.apply Apply the predicate while this attempt is current.
     * @param {Function} action.complete Present the successfully selected area.
     * @param {Function} action.cancel Cancel the explicitly applied selection.
     * @param {Object|null} action.filter Current analysis predicate, if selected.
     * @param {string} [action.applyLabel] Action label; defaults to selecting features and calculating statistics.
     * @param {string} [action.help] Description of the action's effect.
     * @param {string} [action.filterLabel] Name for the action's applied predicate.
     * @param {()=>void} [action.onClose] Release action-owned preparation when the panel closes or changes targets.
     * @return {void}
     */
    open(key, action = null) {
        const target = this.getTarget(key);
        if (!target) return;
        if (!this.host && action === null && this.action === null && this.key === key) {
            this.opener = this.document.activeElement;
            this.refresh();
            this.inspection.showFilter(target.label);
            this.enabled.focus();
            return;
        }
        if (this.key !== null) {
            this.action?.onClose?.();
            if (this.timer !== null) void this.#apply();
        }
        this.#cancelTimer();
        if (this.zoomRequest?.fromEditor) this.cancelZoom();
        this.zoomStatus.textContent = "";
        this.key = key;
        if (this.conditionChoices) {
            this.conditionChoices.hidden = true;
            this.add.setAttribute("aria-expanded", "false");
        }
        this.action = action;
        this.cancelButton.hidden = true;
        this.generation++;
        this.applyButton.textContent = action?.applyLabel ?? (action ? "Use filtered features & calculate" : "Apply now");
        this.help.textContent = action?.help ?? (action
            ? "Use all matching polygons, including hidden ones."
            : "Counts cover the whole layer. Filters affect labels, inspection and new plots. Colors and ranges stay the same.");
        this.opener = this.document.activeElement;
        this.draft = structuredClone(action?.filter ?? target.filter ?? EMPTY_VECTOR_FILTER);
        this.title.textContent = target.label;
        this.#renderDraft();
        this.refresh();
        this.#validate();
        if (this.host) this.root.hidden = false;
        else this.inspection.showFilter(target.label);
        (this.host ? this.closeButton : this.enabled).focus();
    }

    /** Refresh the layer name, applied state and counts without disrupting typing or activating the panel. @return {void} */
    refresh() {
        this.#checkZoomTarget();
        if (this.key === null) return;
        const target = this.getTarget(this.key);
        if (!target) { this.close(); return; }
        if (this.fieldSignature !== JSON.stringify(target.fields)) this.#renderRules();
        if (this.getPolygonLayers && this.draft.rules.some(rule => rule.operator === "intersects")) {
            const choices = this.getPolygonLayers(this.key);
            if (this.polygonSignature !== JSON.stringify(choices)) {
                this.#refreshPolygonChoices(choices);
                this.#validate();
            }
        }
        this.zoomButton.hidden = !this.onZoom || !!this.host || !!this.action || !target.source;
        this.title.textContent = target.label;
        if (!this.host) this.inspection.updateFilterName(target.label);
        const layerName = id => this.getPolygonLayers?.(this.key).find(choice => choice.id === id)?.label;
        this.applied.textContent = this.action
            ? `${this.action.filterLabel ?? "Sampling filter"}: ${vectorFilterSummary(this.action.filter ?? target.filter, layerName)}`
            : `Applied: ${vectorFilterSummary(target.filter, layerName)}`;
        this.count.textContent = this.action ? "" : target.status || "";
        this.add.disabled = (!this.getPolygonLayers && !target.fields.length) || this.draft.rules.length >= MAX_VECTOR_FILTER_RULES;
        if (this.conditionChoices) this.conditionChoices.children[0].disabled = !target.fields.length;
    }

    /** Apply pending map edits, release action preparation and hide the filter editor.
     * @param {Object} [options] Focus after dismissal.
     * @param {boolean} [options.focusOpener=true] Return focus to the opening control. The map tab row handles focus for its own ×.
     * @return {void}
     */
    close({ focusOpener = true } = {}) {
        if (this.key === null) return;
        if (this.zoomRequest?.fromEditor) this.cancelZoom();
        this.#clearValuePickers();
        if (this.timer !== null) { this.#cancelTimer(); if (!this.action) void this.#apply(); }
        this.action?.onClose?.();
        this.key = null;
        if (this.host) this.root.hidden = true;
        else this.inspection.hideFilter();
        if (focusOpener && this.opener?.isConnected && !this.opener.disabled) this.opener.focus();
    }

    /** Detach panel listeners and cancel timers on teardown. @return {void} */
    destroy() {
        this.destroyed = true;
        this.cancelZoom();
        this.pendingAction?.cancel();
        this.#cancelTimer();
        this.#clearValuePickers();
        this.generation++;
        for (const [element, type, listener] of this.listeners) element.removeEventListener(type, listener);
        this.listeners = [];
    }

    /**
     * Cancel the pending filtered zoom and update the control that started it.
     * @param {string} [message=""] Optional readable cancellation feedback.
     * @return {void}
     */
    cancelZoom(message = "") {
        if (this.zoomRequest === null) return;
        const request = this.zoomRequest;
        this.zoomRequest = null;
        request.controller.abort();
        request.report(message, null);
    }

    /**
     * Cancel an outstanding zoom if its control, source or applied predicate has changed.
     * @return {boolean} Whether a current request can still move the map.
     */
    #checkZoomTarget() {
        const request = this.zoomRequest;
        if (!request) return false;
        const target = this.getTarget(request.key);
        if (target && (request.fromEditor ? this.key === request.key : target.visible) &&
            JSON.stringify([target.source, target.appliedFilter ?? target.filter]) === request.identity) return true;
        this.cancelZoom("The layer or its filter changed. Zoom again to find its features.");
        return false;
    }

    /**
     * Fit the map to one layer's applied filter and report progress where the user requested it.
     * @param {string} key Retained layer to locate, independent of the open editor.
     * @param {FilterZoomFeedback} [reportInList] Show progress at the list entry. Omit for the editor's own button.
     * @return {Promise<void>} Settles after the map fit, an empty result, cancellation or a reported read error.
     */
    async zoomToFilteredFeatures(key, reportInList) {
        const target = this.getTarget(key);
        const fromEditor = !reportInList;
        if (!this.onZoom || this.destroyed || !target) return;
        const filter = target.appliedFilter ?? target.filter;
        if (fromEditor && (this.host || this.action || !target.source)) return;
        if (!fromEditor && (!target.visible || !filter.enabled || !filter.rules.length)) return;
        this.cancelZoom();
        const report = reportInList ?? this.reportEditorZoom;
        const request = {key, fromEditor, report, identity: JSON.stringify([target.source, filter]), controller: new AbortController()};
        this.zoomRequest = request;
        report(`Finding filtered features in ${target.label}…`, () => {
            if (this.zoomRequest === request) this.cancelZoom("Zoom cancelled.");
        });
        let bbox = null;
        let message;
        try {
            const result = target.getFilteredExtent ? target.getFilteredExtent()
                : await this.loadExtent(target.source, structuredClone(filter), request.controller.signal);
            bbox = result.bbox;
            message = bbox === null
                ? (result.matched === 0 ? "No features match the applied filter." : "Matching features have no coordinates to zoom to.")
                : `Showing ${result.matched.toLocaleString()} matching ${result.matched === 1 ? "feature" : "features"}.`;
        } catch (error) {
            message = error.name === "AbortError" ? "" : error.message;
        }
        if (this.zoomRequest !== request || !this.#checkZoomTarget()) return;
        // Release ownership before fitBounds emits movestart.
        this.zoomRequest = null;
        report(message, null);
        if (bbox !== null) this.onZoom(bbox);
    }

    /**
     * Track a fixed DOM listener for teardown.
     * @param {Element} element Event target.
     * @param {string} type Event type.
     * @param {Function} listener Event listener.
     * @return {void}
     */
    #listen(element, type, listener) {
        element.addEventListener(type, listener);
        this.listeners.push([element, type, listener]);
    }

    /** Cancel scheduled edits without changing the applied filter. @return {void} */
    #cancelTimer() {
        if (this.timer !== null) this.clearTimer(this.timer);
        this.timer = null;
    }

    /**
     * Validate input and schedule only complete rules.
     * @param {boolean} [immediate=false] Apply a complete clear/disable action now.
     * @return {void}
     */
    #changed(immediate = false) {
        this.generation++;
        if (!this.action) this.getTarget(this.key)?.cancelPending();
        this.#cancelTimer();
        if (!this.#validate()) return;
        if (this.action) { this.refresh(); return; }
        this.status.textContent = "";
        if (immediate) void this.#apply();
        else this.timer = this.setTimer(() => { this.timer = null; void this.#apply(); }, 450);
        this.refresh();
    }

    /** Validate the draft and explain any retained prior filter. @return {Object|null} */
    #validate() {
        const target = this.getTarget(this.key);
        if (!target) return null;
        try {
            const candidate = normalizeVectorFilter(viewFilter(this.draft), target.fields);
            for (const rule of candidate.rules) {
                if (candidate.enabled && rule.operator === "intersects" && !this.getPolygonLayers?.(this.key).some(layer => layer.id === rule.layerId)) {
                    throw new TypeError("The polygon layer is unavailable. Choose another layer.");
                }
            }
            this.status.textContent = this.action ? "Apply when all conditions are ready. Text comparisons are case-sensitive." : "Changes apply automatically. Text comparisons are case-sensitive.";
            this.status.classList.remove("is-error");
            this.applyButton.disabled = false;
            return candidate;
        } catch (error) {
            this.status.textContent = `${error.message} The previous filter is still active.`;
            this.status.classList.add("is-error");
            this.applyButton.disabled = true;
            return null;
        }
    }

    /** Apply a captured target; stale replies cannot overwrite another draft. @return {Promise<void>} */
    async #apply() {
        const target = this.getTarget(this.key);
        const candidate = this.#validate();
        if (!target || !candidate) return;
        const key = this.key, generation = this.generation;
        const action = this.action;
        const attempt = ++this.attempt;
        this.pendingAction = action;
        this.status.textContent = "Applying filter…";
        this.applyButton.disabled = true;
        this.cancelButton.hidden = !action;
        try {
            const isCurrent = () => !this.destroyed && key === this.key && generation === this.generation && attempt === this.attempt;
            const result = await (action ? action.apply(candidate, isCurrent) : target.apply(candidate));
            if (result === null || attempt !== this.attempt || this.destroyed) return;
            if (action) {
                if (key === this.key && generation === this.generation) this.close();
                action.complete(result);
                return;
            }
            if (key !== this.key || generation !== this.generation) return;
            this.status.textContent = "";
            this.refresh();
        } catch (error) {
            if (key !== this.key || generation !== this.generation || attempt !== this.attempt || error.name === "AbortError") return;
            this.status.textContent = action ? error.message
                : `${error.message} The previous filter is still active.`;
            this.status.classList.add("is-error");
        } finally {
            if (attempt === this.attempt) this.pendingAction = null;
            if (attempt === this.attempt) this.cancelButton.hidden = true;
            if (key === this.key && generation === this.generation && attempt === this.attempt) this.applyButton.disabled = false;
        }
    }

    /** Render fixed options and rule rows for a newly selected draft. @return {void} */
    #renderDraft() {
        this.enabled.checked = this.draft.enabled;
        this.match.value = this.draft.match;
        this.#renderRules();
    }

    /** Release suggestions when closing, replacing a source or rebuilding rules. @return {void} */
    #clearValuePickers() {
        for (const picker of this.valuePickers) picker.destroy();
        this.valuePickers = [];
    }

    /** Append a field comparison or a spatial condition and focus its first choice.
     * @param {boolean} spatial Whether to choose a polygon view.
     * @return {void}
     */
    #addCondition(spatial) {
        const target = this.getTarget(this.key);
        if (!target || this.draft.rules.length >= MAX_VECTOR_FILTER_RULES) return;
        const field = target.fields[0];
        if (!spatial && !field) return;
        this.draft.rules.push(spatial ? {operator: "intersects", layerId: ""}
            : {field: field.name, operator: vectorFilterOperators(field.type)[0].value, value: ""});
        if (this.conditionChoices) {
            this.conditionChoices.hidden = true;
            this.add.setAttribute("aria-expanded", "false");
        }
        this.#renderRules(); this.#changed();
        this.rules.lastElementChild?.querySelector("select")?.focus();
    }

    /** Update spatial choices and counts without moving keyboard focus.
     * @param {Array<{id:string,label:string,count?:string}>} choices Eligible source views.
     * @return {void}
     */
    #refreshPolygonChoices(choices) {
        this.polygonSignature = JSON.stringify(choices);
        for (const {select, rule} of this.polygonSelects) {
            const options = [{id: "", label: "Choose a polygon layer"}, ...choices];
            if (rule.layerId && !choices.some(choice => choice.id === rule.layerId)) {
                options.push({id: rule.layerId, label: "Unavailable polygon layer"});
            }
            if (this.drawPolygon) options.push({id: "draw", label: "Draw a polygon…"});
            select.replaceChildren(...options.map(choice => {
                const option = this.document.createElement("option");
                option.value = choice.id;
                option.textContent = choice.count ? `${choice.label} (${choice.count})` : choice.label;
                return option;
            }));
            select.value = rule.layerId;
        }
    }

    /** Render accessible field/operator/value rows; input edits keep focus. @return {void} */
    #renderRules() {
        this.#clearValuePickers();
        this.polygonSelects = [];
        const target = this.getTarget(this.key);
        const fields = target?.fields ?? [];
        this.fieldSignature = JSON.stringify(fields);
        const source = target?.source, key = this.key;
        this.rules.replaceChildren(...this.draft.rules.map((rule, index) => {
            const row = this.document.createElement("div"); row.className = "vector-filter-rule";
            const select = (label, options, selected) => {
                const element = this.document.createElement("select");
                element.setAttribute("aria-label", `Condition ${index + 1} ${label}`);
                for (const { value, label: text } of options) {
                    const option = this.document.createElement("option"); option.value = value; option.textContent = text; element.append(option);
                }
                element.value = selected;
                return element;
            };
            if (rule.operator === "intersects") {
                const label = this.document.createElement("label");
                label.textContent = "Intersects";
                const polygon = select("polygon layer", [], rule.layerId);
                this.polygonSelects.push({select: polygon, rule});
                polygon.addEventListener("change", async () => {
                    const drawn = polygon.value === "draw";
                    let selected = polygon.value;
                    if (drawn) {
                        try { selected = await this.drawPolygon(); }
                        catch (error) {
                            if (this.key === key && this.draft.rules.includes(rule)) this.status.textContent = error.message;
                            selected = null;
                        }
                    }
                    if (this.key !== key || !this.draft.rules.includes(rule)) return;
                    if (selected !== null) rule.layerId = selected;
                    this.#refreshPolygonChoices(this.getPolygonLayers?.(key) ?? []);
                    if (drawn && this.key === key) {
                        if (!this.host) this.inspection.showFilter(target.label);
                        polygon.focus();
                    }
                    if (selected !== null) this.#changed();
                });
                label.append(polygon); row.append(label);
            } else {
                const field = select("field", fields.map(({ name }) => ({ value: name, label: name })), rule.field);
                const type = fields.find(({ name }) => name === rule.field)?.type;
                const operator = select("comparison", vectorFilterOperators(type), rule.operator);
                field.addEventListener("change", () => {
                    rule.field = field.value;
                    const options = vectorFilterOperators(fields.find(({ name }) => name === rule.field)?.type);
                    rule.operator = options[0].value; rule.value = "";
                    this.#renderRules(); this.#changed();
                    this.rules.children[index]?.querySelectorAll("select")[1]?.focus();
                });
                operator.addEventListener("change", () => {
                    rule.operator = operator.value;
                    rule.value = ["missing", "present"].includes(rule.operator) ? null : "";
                    this.#renderRules(); this.#changed();
                    this.rules.children[index]?.querySelectorAll("select")[1]?.focus();
                });
                row.append(field, operator);
                if (!["missing", "present"].includes(rule.operator)) {
                    const kind = vectorFilterFieldKind(type);
                    const input = kind === "boolean" ? select("value", [
                        { value: "", label: "Choose value" }, { value: "true", label: "True" }, { value: "false", label: "False" },
                    ], String(rule.value)) : this.document.createElement("input");
                    if (kind !== "boolean") {
                        input.type = kind === "number" ? "number" : kind === "date" ? "date" : "text";
                        input.step = "any"; input.maxLength = 256; input.value = rule.value ?? "";
                        input.placeholder = kind === "number" ? "Enter number" : "Enter value";
                        input.setAttribute("aria-label", `Condition ${index + 1} value`);
                    }
                    input.addEventListener(kind === "boolean" ? "change" : "input", () => {
                        rule.value = kind === "number" ? (input.value.trim() === "" ? "" : Number(input.value)) :
                            kind === "boolean" ? (input.value === "" ? "" : input.value === "true") : input.value;
                        this.#changed();
                    });
                    row.append(input);
                    if (kind === "string" && source) {
                        const picker = new VectorFilterValuePicker({documentContext: this.document, input,
                            field: rule.field, condition: index + 1, setTimer: this.setTimer, clearTimer: this.clearTimer,
                            isCurrent: () => !this.destroyed && this.key === key && this.getTarget(key) !== null,
                            loadValues: (query, signal) => this.loadValues(source, query, signal),
                            acceptsValue: value => {
                                try {
                                    normalizeVectorFilter({enabled: true, match: "all", rules: [{...rule, value}]}, fields);
                                    return true;
                                } catch { return false; }
                            },
                            selectValue: value => { rule.value = value; input.value = value; this.#changed(); },
                        });
                        input.addEventListener("input", () => picker.close());
                        this.valuePickers.push(picker); row.append(picker.root);
                    }
                }
            }
            const remove = this.document.createElement("button"); remove.type = "button"; remove.className = "secondary-button";
            remove.textContent = "Remove"; remove.setAttribute("aria-label", `Remove condition ${index + 1}`);
            remove.addEventListener("click", () => { this.draft.rules.splice(index, 1); this.#renderRules(); this.#changed(); this.add.focus(); });
            row.append(remove);
            return row;
        }));
        if (this.polygonSelects.length) this.#refreshPolygonChoices(this.getPolygonLayers?.(key) ?? []);
        this.add.disabled = (!this.getPolygonLayers && !fields.length) || this.draft.rules.length >= MAX_VECTOR_FILTER_RULES;
    }
}

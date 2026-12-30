/** Present key-protected dataset and tool recommendations within the current map. */
import {getAskMarkdownText, renderAskMarkdown} from "./ask-markdown.js";
import {initializeAskNavigation} from "./ask-navigation.js";
import {appendCatalogResults, createAnswerDatasetLists} from "./ask-results.js";
import {appendMapBatch} from "./ask-map-layers.js";

/** @typedef {import("./ask-results.js").CatalogSearch} CatalogSearch */
/** @typedef {import("./ask-results.js").CatalogMatch} CatalogMatch */
/** @typedef {import("./ask-results.js").AskReference} AskReference */
/** @typedef {"add"|"adding"|"reveal"|"on-map"|null} DatasetAction Map command or status, or null for Catalog only. */
/** @typedef {{collection:string,id:string,position:number}} ShownDataset Catalog identity and one-based citation number in a completed answer. */
/** @typedef {{role:"user",text:string}|{role:"assistant",text:string,datasets?:ShownDataset[],searches?:CatalogSearch[]}} AskMessage */
/** @typedef {{enabled:boolean,authorized:boolean}} AskAccess */
/** @typedef {{layers:string[],area:string|null,catalog:boolean,histogram:boolean,inspect_point:boolean,
 * heat_map:boolean,lasso:boolean,raster_statistics:boolean,vector_statistics:boolean,
 * run_models:boolean,model_ids:readonly string[]|null}} AskWorkspace Available commands and public context when asking. */

/** @typedef {Extract<AskReference,{kind:"dataset"}>} DatasetReference */
/** @typedef {{answer:string,references:AskReference[],searches?:CatalogSearch[],map_layers?:DatasetReference[]|"previous"}} AskReply Verified content and one-time additions from a completed answer. */
/** @typedef {{type:"delta",text:string}|{type:"reset"}|{type:"error",status:number,detail:string}|({type:"done"} & AskReply)} AnswerUpdate */
/** @typedef {{type:"matches",matches:CatalogMatch[]}|{type:"error",detail:string}|{type:"done"}} ResultsUpdate */

const retryQuestion = "Couldn’t get an answer. Your question is still here. Try sending it again.";
const maxHistoryMessages = 12;
const maxDatasetsPerAnswer = 8;

/** Explain why commands that start work need an explicit choice in Tools. */
const toolInstructions = new Map([
    ["heat-map", "Choose Heat map in Tools to temporarily replace the map display with counts of rasters meeting their cutoffs."],
    ["raster-statistics", "Choose Raster statistics in Tools to compare visible rasters. A previous sample may resume."],
    ["vector-statistics", "Choose Vector layer statistics in Tools to read a numeric field across the whole layer, including filtered-out features."],
]);

/** Read complete lines from an AskEO stream, including records split across reads.
 * @template {AnswerUpdate|ResultsUpdate} Update
 * @param {Response} response Successful same-origin response.
 * @returns {AsyncGenerator<Update[]>} One batch of updates per read, through the terminal record.
 * @throws {Error} The stream failed, was cancelled or ended without a complete response.
 */
async function* readUpdates(response) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
        while (true) {
            const {done, value} = await reader.read();
            if (done) throw new Error("The response was interrupted.");
            const lines = (buffer + value).split("\n");
            buffer = lines.pop();
            if (lines.length) yield lines.map(line => JSON.parse(line));
        }
    } finally {
        reader.releaseLock();
    }
}

/** Decode the final reply, keeping provisional text out of history and controls.
 * @param {Response} response Successful Ask response.
 * @param {(text:string)=>void} preview Show provisional text or clear it before a lookup.
 * @returns {Promise<AskReply>} Completed answer.
 * @throws {Error} The provider or stream failed before finishing.
 */
async function readAnswer(response, preview) {
    let text = "";
    /** @type {AsyncGenerator<AnswerUpdate[]>} */
    const records = readUpdates(response);
    for await (const updates of records) {
        for (const update of updates) {
            if (update.type === "done") return update;
            if (update.type === "error") throw Object.assign(new Error(update.detail), {status:update.status});
            if (update.type === "reset") text = "";
            else if (update.type === "delta") text += update.text;
        }
        preview(text);
    }
}

/** Bind an in-memory conversation and sharing preview to the AskEO reader.
 * Completed answers can be copied with their references. If clipboard access fails,
 * offer the same text for manual copying while the conversation is still open.
 * @param {Document} doc Map document containing the Ask page.
 * @param {Object} options Actions provided by browser composition.
 * @param {()=>AskWorkspace} options.workspace Describe the map's current public context and available tools.
 * @param {(focusQuestion:()=>void)=>Promise<void>} options.unlock Open key entry and return focus after confirmed AskEO access.
 * @param {(ref:AskReference)=>DatasetAction} options.datasetAction Current map action for a verified dataset.
 * @param {import("./ask-map-layers.js").LayerKind} options.layerKind Identify supported map layers.
 * @param {import("./ask-map-layers.js").AddLayer} options.addLayer Add a fresh Catalog item and return its Undo action.
 * @param {(ref:AskReference,button:HTMLButtonElement,action:"open"|"reveal",context?:AbortSignal)=>Promise<void>} options.openReference
 *     Open the recommendation in the current map context or reveal its existing layer.
 * @param {typeof fetch} [options.request] Same-origin HTTP transport.
 * @returns {{setActive:(active:boolean)=>void,refreshAccess:()=>Promise<AskAccess|null>,refreshDatasets:()=>void,refreshSharing:()=>void,
 * captureReference:(button:HTMLButtonElement)=>()=>HTMLButtonElement|null,resetContext:()=>void,clearConversation:()=>void,destroy:()=>void}}
 * Panel lifecycle, dataset return location, map replacement and layer updates.
 */
export function initializeAskPanel(doc, {workspace, unlock, datasetAction, layerKind, addLayer, openReference, request = globalThis.fetch}) {
    const form = doc.querySelector("#ask-form");
    const question = doc.querySelector("#ask-question");
    const send = doc.querySelector("#ask-send");
    const cancel = doc.querySelector("#ask-cancel");
    const enterKey = doc.querySelector("#ask-unlock");
    const manageKeys = doc.querySelector("#ask-manage-keys");
    const copyDialog = doc.querySelector("#ask-copy-dialog");
    const copyText = doc.querySelector("#ask-copy-text");
    const retry = doc.querySelector("#ask-retry");
    const progress = doc.querySelector("#ask-progress");
    const status = doc.querySelector("#ask-status");
    const context = doc.querySelector("#ask-context");
    let referenceError = "";
    const transcript = doc.querySelector("#ask-transcript");
    const greeting = doc.querySelector("#ask-greeting");
    const examples = doc.querySelectorAll("[data-ask-example]");
    const sharing = doc.querySelector("#ask-sharing");
    const sharingSummary = doc.querySelector("#ask-sharing-summary");
    const sharingDetails = doc.querySelector("#ask-sharing-details");
    const answerNav = doc.querySelector("#ask-answer-nav");
    let navigation = initializeAskNavigation(doc);
    const listeners = new AbortController();
    const options = {signal:listeners.signal};
    /** @type {AskMessage[]} */
    const history = [];
    /** @type {Set<()=>void>} Refresh the map command beside each current dataset. */
    const datasetUpdates = new Set();
    let searchContext = new AbortController();
    /** @type {DatasetReference[]} Untruncated recommendations from the preceding answer on this map. */
    let recommendations = [];
    let mapAccess = new AbortController();
    let active = false;
    /** @type {"unknown"|"disabled"|"denied"|"allowed"} */
    let accessState = "unknown";
    /** @type {Set<()=>void>} Open searches to refresh when access changes. */
    const searchUpdates = new Set();

    /** Retire the conversation on confirmed loss, but let a failed check retry open searches.
     * @param {"unknown"|"disabled"|"denied"|"allowed"} next Outcome of the latest check.
     * @returns {void}
     */
    function setAccessState(next) {
        if (accessState === next) return;
        accessState = next;
        if (next !== "allowed") {
            mapAccess.abort();
            mapAccess = new AbortController();
        }
        if (next === "disabled" || next === "denied") discardConversation();
        for (const update of searchUpdates) update();
    }

    /** Describe the available recovery control before reading a saved search.
     * @returns {string} An explanation, or an empty string when the search can run.
     */
    function searchUnavailable() {
        if (!workspace().catalog) return "Catalog search is unavailable on this map.";
        if (accessState === "disabled") return "AskEO is not enabled on this site.";
        if (accessState === "unknown") return "Choose “Check access again” to load matches.";
        if (accessState === "denied") return "Choose “Enter access key” to view matching datasets.";
        return "";
    }

    /** @type {AbortController|null} */
    let accessRead = null;
    /** @type {{turn:AbortController,workspace:AskWorkspace}|null} The map snapshot sent with the current question. */
    let pending = null;

    /** Offer example questions only while the greeting has an empty draft.
     * @returns {void}
     */
    function updateExamples() {
        for (const example of examples) example.hidden = question.value !== "";
    }

    /** Apply a request's access denial even if an earlier status check is still pending.
     * @returns {void}
     */
    function requireAccessKey() {
        accessRead?.abort();
        setAccessState("denied");
        enterKey.hidden = false;
        retry.hidden = true;
        status.textContent = "AskEO requires an access key.";
        updateControls();
    }

    /** Keep Cancel reachable during a pending request. Only allow key management and new questions with access.
     * @returns {void}
     */
    function updateControls() {
        const empty = !transcript.children.length;
        const authorized = accessState === "allowed";
        greeting.hidden = !authorized || !empty;
        transcript.hidden = answerNav.hidden = empty;
        form.hidden = !authorized && !pending;
        manageKeys.hidden = !authorized;
        send.hidden = send.disabled = Boolean(pending);
        question.readOnly = Boolean(pending);
        cancel.hidden = !pending;
        transcript.setAttribute("aria-busy", String(Boolean(pending)));
        form.setAttribute("aria-busy", String(Boolean(pending)));
        updateExamples();
        refreshSharing();
    }

    /** Describe the next question's map context, keeping the submitted snapshot while waiting for its answer.
     * @returns {void}
     */
    function refreshSharing() {
        if (accessState !== "allowed") {
            sharingSummary.textContent = "";
            sharingDetails.replaceChildren();
            return;
        }
        if (!active) return;
        const submitted = pending && !pending.turn.signal.aborted;
        const map = submitted ? pending.workspace : workspace();
        const count = map.layers.length;
        const scope = count ? count + (count === 1 ? " layer" : " layers") : "Map context";
        sharingSummary.textContent = " · " + scope + (history.length ? " and history" : "");
        if (!sharing.open) {
            sharingDetails.replaceChildren();
            return;
        }

        const introduction = doc.createElement("p");
        introduction.textContent = submitted ? "This is the context for the question you just sent."
            : "AskEO sends your question to OpenAI with this information.";
        sharingDetails.replaceChildren(introduction);

        /** Append a labeled line, preserving literal names and map coordinates.
         * @param {string} label Kind of information shared.
         * @param {string} value Details for this question.
         * @returns {void}
         */
        function appendSharingDetail(label, value) {
            const line = doc.createElement("p");
            const title = doc.createElement("strong");
            title.textContent = label;
            line.append(title, " · " + value);
            sharingDetails.append(line);
        }

        if (map.area) appendSharingDetail("Area or selection", map.area);
        appendSharingDetail("Visible layers", count ? "Up to 30 names in map order, 200 characters each" : "None");
        if (count) {
            const list = doc.createElement("ul");
            for (const name of map.layers) {
                const item = doc.createElement("li");
                item.textContent = name;
                list.append(item);
            }
            sharingDetails.append(list);
        }
        const conversation = history.length
            ? "Up to " + history.length + " recent messages. Older messages may be left out."
            : "No previous messages.";
        const filters = map.catalog && history.some(message => message.searches?.length)
            ? " The latest AskEO Catalog search filters may also be shared." : "";
        appendSharingDetail("Conversation", conversation + filters);
        const tools = [];
        if (map.catalog) tools.push("Catalog search");
        if (map.inspect_point) tools.push("Inspect point");
        if (map.histogram) tools.push("Raster histogram");
        if (map.heat_map) tools.push("Heat map");
        if (map.lasso) tools.push("Lasso features");
        if (map.raster_statistics) tools.push("Raster statistics");
        if (map.vector_statistics) tools.push("Vector layer statistics");
        if (map.run_models && map.model_ids?.length !== 0) tools.push("permitted Data tools");
        appendSharingDetail("Available map tools", tools.join(", ") || "None");
        const note = doc.createElement("p");
        note.textContent = "OpenAI can also receive lookup results. Keep sensitive details out of questions and layer names.";
        sharingDetails.append(note);
    }

    /** Refresh key entry and the question form when AskEO opens or this browser's keys change.
     * Retire a failed check's message on recovery, even while a question is still running.
     * @returns {Promise<AskAccess|null>} The server's decision, or null for an inactive panel, superseded check or failed request.
     */
    async function refreshAccess() {
        if (!active) return null;
        accessRead?.abort();
        const read = new AbortController();
        accessRead = read;
        try {
            const response = await request("/api/ask/status", {cache:"no-store",signal:read.signal});
            if (!response.ok) throw new Error("Could not check AskEO access.");
            const access = await response.json();
            if (read.signal.aborted) return null;
            const authorized = access.enabled && access.authorized;
            const recovering = accessState === "unknown";
            setAccessState(!access.enabled ? "disabled" : authorized ? "allowed" : "denied");
            enterKey.hidden = !access.enabled || authorized;
            retry.hidden = true;
            if (!pending || recovering) status.textContent = !access.enabled ? "AskEO is not enabled on this site." :
                authorized ? "" : "AskEO requires an access key.";
            return access;
        } catch (error) {
            if (read.signal.aborted) return null;
            setAccessState("unknown");
            enterKey.hidden = true;
            retry.hidden = false;
            status.textContent = "Couldn’t check AskEO access.";
            return null;
        } finally {
            if (accessRead === read && !read.signal.aborted) {
                updateControls();
                if (doc.activeElement === doc.querySelector("#ask-back-tools")) {
                    const target = accessState === "allowed" ? question : enterKey.hidden ? retry : enterKey;
                    if (!target.hidden) target.focus({preventScroll:true});
                }
            }
        }
    }

    /** Keep map commands and sharing details current while the conversation is visible. @returns {void} */
    function refreshDatasets() {
        if (!active) return;
        for (const update of datasetUpdates) update();
        refreshSharing();
    }

    /** Keep the action beside the Catalog link and bind each addition to the map active at the click.
     * @param {HTMLElement} row Citation or search result containing the dataset name.
     * @param {Extract<AskReference, {kind:"dataset"}>} ref Verified Catalog item.
     * @param {string} actionName Dataset name and, for repeated titles, its citation number.
     * @param {number} answerNumber Answer that recommended the dataset.
     * @param {AbortSignal} signal Retire the action on map replacement, access loss or list closure.
     * @returns {void}
     */
    function appendMapAction(row, ref, actionName, answerNumber, signal) {
        const map = doc.createElement("button");
        map.type = "button";
        map.className = "ask-map-action";
        const error = doc.createElement("p");
        error.setAttribute("role", "alert");
        row.append(map, error);
        let adding = false;

        /** Refresh the same button so focus survives a publication or layer change. @returns {void} */
        function updateMapAction() {
            const action = adding ? "adding" : datasetAction(ref);
            map.hidden = action === null;
            if (action === null || map.dataset.action === action) return;
            map.dataset.action = action;
            const onMap = action === "reveal" || action === "on-map";
            if (onMap) error.textContent = "";
            map.textContent = onMap ? "On map" : action === "adding" ? "Adding…" : "Add to map";
            const label = action === "reveal" ? "On map — show " + actionName + " in Map layers"
                : map.textContent + " — " + actionName;
            map.setAttribute("aria-label", label + ", answer " + answerNumber);
            map.setAttribute("aria-busy", String(action === "adding"));
            map.setAttribute("aria-disabled", String(action === "adding" || action === "on-map"));
        }
        map.addEventListener("click", async () => {
            const action = map.dataset.action;
            if (action !== "add" && action !== "reveal") return;
            const mapSignal = searchContext.signal;
            adding = action === "add";
            error.textContent = "";
            updateMapAction();
            try {
                if (action === "add") await addLayer(ref, undefined, mapSignal);
                else await openReference(ref, map, action);
            } catch (failure) {
                if (!signal.aborted) error.textContent = failure.message || "Couldn’t open this layer.";
            } finally {
                adding = false;
                if (!signal.aborted) updateMapAction();
            }
        }, {signal});
        datasetUpdates.add(updateMapAction);
        signal.addEventListener("abort", () => {
            datasetUpdates.delete(updateMapAction);
            map.hidden = true;
            error.textContent = "";
        }, {once:true});
        updateMapAction();
    }

    /** Append a question or answer with space for controls beside the speaker's name.
     * @param {string} speaker Visible speaker name.
     * @param {HTMLElement} content Plain question or Markdown container.
     * @returns {{section:HTMLElement,byline:HTMLDivElement}} Message and its speaker row.
     */
    function appendMessage(speaker, content) {
        const section = doc.createElement("section");
        const byline = doc.createElement("div");
        const heading = doc.createElement("h3");
        heading.textContent = speaker;
        byline.append(heading);
        section.append(byline, content);
        transcript.append(section);
        return {section, byline};
    }

    /** Offer a plain text copy of one final answer, including its numbered sources and tools.
     * @param {HTMLElement} byline Speaker row that stays in view as this answer scrolls.
     * @param {HTMLElement} content Formatted answer including inline footnote numbers.
     * @param {AskReference[]} references Verified references in citation order.
     * @param {number} answerNumber One-based position in the visible conversation.
     * @returns {void}
     */
    function addCopyButton(byline, content, references, answerNumber) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "ask-copy";
        button.textContent = "Copy";
        button.title = "Copy answer";
        button.setAttribute("aria-label", "Copy answer " + answerNumber);
        const feedback = doc.createElement("span");
        feedback.setAttribute("role", "status");
        byline.append(feedback, button);
        const sources = references.map((ref, index) => "[" + (index + 1) + "] " + ref.title).join("\n");
        /** @type {ReturnType<typeof setTimeout>|undefined} */
        let timer;
        button.addEventListener("click", async () => {
            const text = getAskMarkdownText(content) + (sources ? "\n\n" + sources : "");
            clearTimeout(timer);
            feedback.textContent = "";
            try {
                await doc.defaultView.navigator.clipboard.writeText(text);
            } catch {
                if (!active || !transcript.contains(button)) return;
                copyText.value = text;
                copyDialog.showModal();
                copyText.select();
                return;
            }
            feedback.textContent = "Copied";
            timer = setTimeout(() => { feedback.textContent = ""; }, 1800);
        });
    }

    /** Replace an empty or reset preview with dots and announce the wait outside the busy log.
     * @param {HTMLElement} content Answer body that will receive the first text.
     * @returns {void}
     */
    function showWaitingDots(content) {
        const dots = doc.createElement("span");
        dots.setAttribute("class", "ask-waiting");
        dots.setAttribute("aria-hidden", "true");
        dots.append(doc.createElement("span"), doc.createElement("span"), doc.createElement("span"));
        content.replaceChildren(dots);
        progress.textContent = "Waiting for an answer…";
    }

    /** Show a source or result with its actions and distinguish reviewed coverage from outer bounds.
     * @param {AskReference|CatalogMatch} ref Numbered source or search result with a reviewed coverage field.
     * @param {string} actionName Distinguishable name for this action.
     * @param {number} answerNumber One-based position in the visible conversation.
     * @param {HTMLElement} [citation] Citation number and optional dataset checkbox.
     * @param {AbortSignal} [signal] Lifetime of the search result or, for citations, the current map.
     * @returns {HTMLDivElement} Reference with current actions and status.
     */
    function createReferenceRow(ref, actionName, answerNumber, citation, signal = searchContext.signal) {
        const row = doc.createElement("div");
        row.className = "ask-reference";
        if (citation) row.append(citation);
        const button = doc.createElement("button");
        button.type = "button";
        row.append(button);
        signal.addEventListener("abort", () => {
            button.setAttribute("aria-disabled", "true");
            button.setAttribute("aria-label", actionName);
            button.title = "";
            if (ref.kind !== "dataset") button.textContent = ref.title;
        }, {once:true});
        button.addEventListener("click", async () => {
            button.disabled = true;
            if (referenceError && status.textContent === referenceError) status.textContent = "";
            try { await openReference(ref, button, "open", searchContext.signal); }
            catch (error) {
                if (signal.aborted) return;
                referenceError = error.message || "This recommendation is no longer available.";
                status.textContent = referenceError;
            }
            finally { button.disabled = false; }
        }, {signal});
        if (ref.kind === "dataset") {
            row.setAttribute("role", "group");
            row.setAttribute("aria-label", actionName + ", answer " + answerNumber);
            button.className = "ask-catalog";
            button.textContent = citation ? ref.title : actionName;
            button.title = "View in Catalog";
            button.setAttribute("aria-label", actionName + " — View in Catalog, answer " + answerNumber);
            appendMapAction(row, ref, actionName, answerNumber, signal);
            if (ref.geographic_extent || "scope" in ref) {
                const coverage = doc.createElement("small");
                coverage.textContent = ref.geographic_extent ? "Geographic extent · " + ref.geographic_extent
                    : ref.scope ? "Geographic coverage · " + ref.scope[0].toUpperCase() + ref.scope.slice(1)
                    : "Unknown coverage";
                button.setAttribute("aria-description", coverage.textContent);
                row.append(coverage);
            }
        } else {
            button.className = "ask-tool";
            button.dataset.askTool = ref.id;
            const instruction = ref.kind === "browser" && toolInstructions.get(ref.id);
            button.setAttribute("aria-label", instruction ? "Show " + ref.title + " in Tools" : "Open " + ref.title);
            const title = doc.createElement("span");
            title.textContent = ref.title;
            const open = doc.createElement("span");
            open.className = "ask-open";
            open.textContent = instruction ? "Show in Tools" : "Open";
            button.append(title, open);
            if (instruction) {
                const help = doc.createElement("small");
                help.textContent = instruction;
                row.append(help);
                button.setAttribute("aria-description", instruction);
            }
        }
        return row;
    }

    /** Collect all current matches without creating citations or spending an AskEO call.
     * @param {CatalogSearch} search Filters from a completed answer.
     * @param {AbortSignal} signal Stop the read if the results close or the map changes.
     * @returns {Promise<CatalogMatch[]>} Complete matches followed by related suggestions.
     * @throws {Error} Access expired or the Catalog could not return a complete result.
     */
    async function readMatches(search, signal) {
        const response = await request("/api/ask/results", {
            method:"POST", cache:"no-store", signal,
            headers:{"Content-Type":"application/json","X-EOLab-Ask":"1"},
            body:JSON.stringify(search),
        });
        if (response.status === 403 && !signal.aborted) requireAccessKey();
        if (!response.ok) throw new Error("Couldn’t load matching datasets.");
        /** @type {CatalogMatch[]} */
        const matches = [];
        /** @type {AsyncGenerator<ResultsUpdate[]>} */
        const records = readUpdates(response);
        for await (const updates of records) {
            for (const update of updates) {
                if (update.type === "done") return matches;
                if (update.type !== "matches") throw new Error("Incomplete Catalog search.");
                matches.push(...update.matches);
            }
        }
    }

    /** Connect footnotes in the answer and expanded matches to the same numbered rows.
     * Dataset names open Catalog independently of the map action. Each tool has a single Open button.
     * @param {HTMLElement} section Completed assistant answer.
     * @param {HTMLElement} content Markdown body above the numbered rows.
     * @param {AskReply} reply Final text and verified references in citation order.
     * @param {number} answerNumber One-based position in the visible conversation.
     * @param {Map<DatasetReference,HTMLInputElement>|null} choices Record each checkbox for a manual dataset batch.
     * @returns {{datasets:ShownDataset[],lists:ReturnType<typeof createAnswerDatasetLists>}} Up to eight follow-up hints and the lists for this answer.
     */
    function renderCompletedAnswer(section, content, reply, answerNumber, choices) {
        /** @type {ShownDataset[]} */
        const datasets = [];
        const citations = reply.references.map((ref, index, references) => {
            const citation = "[" + (index + 1) + "]";
            const sameTitle = ref.kind === "dataset" && references.some((other, position) =>
                position !== index && other.kind === "dataset" && other.title === ref.title);
            const actionName = sameTitle ? ref.title + " " + citation : ref.title;
            const number = doc.createElement("span");
            number.textContent = citation;
            if (choices && ref.kind === "dataset") {
                const label = doc.createElement("label");
                const choice = doc.createElement("input");
                choice.type = "checkbox";
                choice.checked = true;
                choice.setAttribute("aria-label", "Select " + actionName + " to add to the map, answer " + answerNumber);
                label.append(choice);
                number.append(label);
                choices.set(ref, choice);
                searchContext.signal.addEventListener("abort", () => label.remove(), {once:true});
            }
            const row = createReferenceRow(ref, actionName, answerNumber, number);
            section.append(row);
            if (ref.kind === "dataset" && datasets.length < maxDatasetsPerAnswer) {
                datasets.push({collection:ref.collection,id:ref.id,position:index + 1});
            }
            return {
                label: "Jump to " + ref.title + ", answer " + answerNumber,
                jump: () => {
                    navigation.jumpToReference(answerNumber, row);
                    row.querySelector("button").focus({preventScroll:true});
                },
            };
        });
        renderAskMarkdown(content, reply.answer, citations);
        const lists = createAnswerDatasetLists(reply.references, (container, numbers) => {
            container.className = "ask-markdown";
            renderAskMarkdown(container, "See " + numbers.join(", ") + " above.", citations);
        });
        return {datasets, lists};
    }

    /** Stream a reply and offer or apply its verified datasets only after completion.
     * Keep only the last six completed exchanges for follow-ups.
     * Restore the original draft for retry if the question fails or is cancelled.
     * Keep the access recovery message until a failed check succeeds or returns a denial.
     * @param {SubmitEvent} event Native form submission.
     * @returns {Promise<void>}
     */
    async function submit(event) {
        event.preventDefault();
        const draft = question.value;
        const text = draft.trim();
        if (accessState !== "allowed" || pending || !text) return;
        const turn = new AbortController();
        const requestWorkspace = workspace();
        pending = {turn, workspace:requestWorkspace};
        const prompt = doc.createElement("p");
        prompt.textContent = text;
        const content = doc.createElement("div");
        content.className = "ask-markdown";
        const {section:user} = appendMessage("You", prompt);
        user.className = "ask-prompt";
        const {section:answer, byline} = appendMessage("AskEO", content);
        byline.className = "ask-answer-heading";
        question.value = "";
        updateControls();
        status.textContent = "";
        showWaitingDots(content);
        const answerNumber = navigation.begin(answer);
        question.focus({preventScroll:true});
        try {
            const response = await request("/api/ask/messages", {
                method:"POST", cache:"no-store", signal:turn.signal,
                headers:{"Content-Type":"application/json","X-EOLab-Ask":"1"},
                body:JSON.stringify({question:text,history,workspace:requestWorkspace}),
            });
            if (!response.ok) {
                const error = await response.json().catch(() => null);
                const message = typeof error?.detail === "string" && error.detail ? error.detail :
                    response.status === 403 ? "Enter an EOLab key with AskEO access." : retryQuestion;
                throw Object.assign(new Error(message), {status:response.status});
            }
            const reply = await readAnswer(response, preview => {
                if (turn.signal.aborted) return;
                if (preview) {
                    if (progress.textContent) progress.textContent = "";
                    renderAskMarkdown(content, preview);
                } else showWaitingDots(content);
                navigation.update();
            });
            turn.signal.throwIfAborted();
            const proposedDatasets = reply.map_layers === "previous" ? recommendations
                : reply.map_layers ?? reply.references.filter(ref => ref.kind === "dataset");
            const choices = !reply.map_layers && proposedDatasets.length > 1 ? new Map() : null;
            const {datasets, lists} = renderCompletedAnswer(answer, content, reply, answerNumber, choices);
            recommendations = proposedDatasets;
            if (reply.map_layers || choices) {
                appendMapBatch(answer, recommendations, {
                    answerNumber, choices, automatic: Boolean(reply.map_layers), layerKind, addLayer, datasetAction,
                    context: searchContext.signal, unavailable: searchUnavailable,
                    hasVisibleLayers: () => workspace().layers.length > 0,
                    access: () => mapAccess.signal, resize: navigation.resizeAnswer,
                });
            }
            for (const search of reply.searches ?? []) {
                const refreshSearch = appendCatalogResults(answer, search, {
                    lists,
                    unavailable: searchUnavailable,
                    read: signal => readMatches(search, signal),
                    dataset: (ref, label, signal) => createReferenceRow(ref, label, answerNumber, undefined, signal),
                    resize: navigation.resizeAnswer,
                    context: searchContext.signal,
                });
                searchUpdates.add(refreshSearch);
            }
            addCopyButton(byline, content, reply.references, answerNumber);
            history.push({role:"user",text}, {
                role:"assistant", text:reply.answer, ...(datasets.length ? {datasets} : {}),
                ...(reply.searches?.length ? {searches:reply.searches} : {}),
            });
            if (history.length > maxHistoryMessages) history.splice(0, 2);
            context.textContent = "";
            if (accessState === "allowed") status.textContent = "";
            navigation.finish();
        } catch (error) {
            if (pending?.turn !== turn) return;
            question.value = draft;
            user.remove();
            answer.remove();
            navigation.discard();
            if (!turn.signal.aborted && error.status === 403) {
                requireAccessKey();
                if (error.message) status.textContent = error.message;
                return;
            }
            if (accessState === "allowed") status.textContent = turn.signal.aborted ? "Question cancelled." :
                error.status && error.message ? error.message : retryQuestion;
        } finally {
            if (pending?.turn === turn) {
                const stopped = doc.activeElement === cancel;
                pending = null;
                progress.textContent = "";
                updateControls();
                if (stopped && active && accessState === "allowed") question.focus({preventScroll:true});
            }
        }
    }

    /** Cancel work for a former map and keep completed answers readable without live actions.
     * @returns {void}
     */
    function resetContext() {
        pending?.turn.abort();
        searchContext.abort();
        recommendations = [];
        searchUpdates.clear();
        searchContext = new AbortController();
        if (history.length) context.textContent = "Map changed. Name the dataset again in your next question.";
        history.length = 0;
        refreshSharing();
    }

    /** Remove the former conversation, draft and manual copy without cancelling the current access check.
     * @returns {void}
     */
    function discardConversation() {
        resetContext();
        pending = null;
        referenceError = "";
        copyDialog.close();
        copyText.value = question.value = context.textContent = progress.textContent = status.textContent = "";
        navigation.destroy();
        transcript.replaceChildren();
        navigation = initializeAskNavigation(doc);
        navigation.refresh();
    }

    sharing.addEventListener("toggle", refreshSharing, options);
    question.addEventListener("input", updateExamples, options);
    for (const example of examples) {
        example.addEventListener("click", () => {
            if (accessState !== "allowed" || pending || question.value) return;
            question.value = example.textContent.trim();
            question.dispatchEvent(new Event("input", {bubbles:true}));
            question.focus({preventScroll:true});
        }, options);
    }
    question.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            form.requestSubmit();
        }
    }, options);
    form.addEventListener("submit", submit, options);
    cancel.addEventListener("click", () => pending?.turn.abort(), options);
    for (const button of [enterKey, manageKeys]) {
        button.addEventListener("click", () => void unlock(() => question.focus({preventScroll:true})), options);
    }
    copyDialog.addEventListener("close", () => { if (!copyDialog.open) copyText.value = ""; }, options);
    retry.addEventListener("click", refreshAccess, options);
    return {
        /** Refresh layer actions, reading position and access when the window opens.
         * @param {boolean} next Whether this panel is visible.
         * @returns {void}
         */
        setActive(next) {
            if (active === next) return;
            active = next;
            if (active) {
                navigation.refresh();
                refreshDatasets();
                void refreshAccess();
            } else accessRead?.abort();
        },
        refreshAccess,
        refreshDatasets,
        captureReference: button => navigation.captureReference(button),
        refreshSharing,
        resetContext,
        /** Clear this tab’s conversation, including any manual copy, after the browser forgets its keys.
         * @returns {void}
         */
        clearConversation() {
            accessRead?.abort();
            discardConversation();
            setAccessState("unknown");
            updateControls();
        },
        /** Stop requests and dismiss manual copying when the map is disposed. @returns {void} */
        destroy() {
            active = false;
            copyDialog.close();
            copyText.value = "";
            listeners.abort();
            accessRead?.abort();
            resetContext();
            navigation.destroy();
        },
    };
}

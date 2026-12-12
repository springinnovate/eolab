/** Present key-protected dataset and tool recommendations within the current map. */
import {renderAskMarkdown} from "./ask-markdown.js";
import {initializeAskNavigation} from "./ask-navigation.js";

/** @typedef {{kind:"dataset"|"model"|"browser",id:string,title:string,collection?:string,version?:string}} AskReference */
/** @typedef {"add"|"adding"|"reveal"|"on-map"|null} DatasetAction Map command or status, or null for Catalog only. */
/** @typedef {{role:"user"|"assistant",text:string}} AskMessage */
/** @typedef {{enabled:boolean,authorized:boolean}} AskAccess */
/** @typedef {{layers:string[],area:string|null,catalog:boolean,histogram:boolean,inspect_point:boolean,run_models:boolean,model_ids:readonly string[]|null}} AskWorkspace */

/**
 * Decode a single question's newline-delimited updates, including records split across reads.
 * Only the server's final answer can supply references or be saved in history.
 * @param {Response} response Successful Ask response.
 * @param {(text:string)=>void} preview Show the current provisional answer, or clear it before a lookup.
 * @returns {Promise<{answer:string,references:AskReference[]}>} Completed, cited answer.
 * @throws {Error} The stream failed, was cancelled or ended without a complete answer.
 */
async function readAnswer(response, preview) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "", text = "";
    try {
        while (true) {
            const {done, value} = await reader.read();
            if (done) throw new Error("The answer was interrupted. Please try again.");
            const lines = (buffer + value).split("\n");
            buffer = lines.pop();
            for (const line of lines) {
                const update = JSON.parse(line);
                if (update.type === "done") return update;
                if (update.type === "error") throw Object.assign(new Error(update.detail), {status:update.status});
                if (update.type === "reset") text = "";
                else if (update.type === "delta") text += update.text;
            }
            if (lines.length) preview(text);
        }
    } finally {
        reader.releaseLock();
    }
}

/** Bind a private, in-memory conversation to the floating Ask window.
 * @param {Document} doc Map document containing the Ask page.
 * @param {Object} options Actions provided by browser composition.
 * @param {()=>AskWorkspace} options.workspace Describe the map's current public context and available tools.
 * @param {(focusQuestion:()=>void)=>Promise<void>} options.unlock Open key entry and return focus after confirmed Ask access.
 * @param {(ref:AskReference)=>DatasetAction} options.datasetAction Current map action for a verified dataset.
 * @param {(ref:AskReference,button:HTMLButtonElement,action:"open"|"add"|"reveal")=>Promise<void>} options.openReference
 *     Open the recommendation, add its dataset or reveal its existing layer.
 * @param {typeof fetch} [options.request] Same-origin HTTP transport.
 * @returns {{setActive:(active:boolean)=>void,refreshAccess:()=>Promise<AskAccess|null>,refreshDatasets:()=>void,destroy:()=>void}} Panel lifecycle and layer updates.
 */
export function initializeAskPanel(doc, {workspace, unlock, datasetAction, openReference, request = globalThis.fetch}) {
    const form = doc.querySelector("#ask-form");
    const question = doc.querySelector("#ask-question");
    const send = doc.querySelector("#ask-send");
    const cancel = doc.querySelector("#ask-cancel");
    const enterKey = doc.querySelector("#ask-unlock");
    const retry = doc.querySelector("#ask-retry");
    const status = doc.querySelector("#ask-status");
    const transcript = doc.querySelector("#ask-transcript");
    const greeting = doc.querySelector("#ask-greeting");
    const answerNav = doc.querySelector("#ask-answer-nav");
    const navigation = initializeAskNavigation(doc);
    const listeners = new AbortController();
    const options = {signal:listeners.signal};
    /** @type {AskMessage[]} */
    const history = [];
    /** @type {Array<()=>void>} Refresh the map command beside each dataset in the conversation. */
    const datasetUpdates = [];
    let active = false, authorized = false;
    /** @type {AbortController|null} */
    let accessRead = null;
    /** @type {AbortController|null} */
    let pending = null;

    /** Reflect the active request and the server's most recent access decision. @returns {void} */
    function updateControls() {
        const empty = !transcript.children.length;
        greeting.hidden = !authorized || !empty;
        transcript.hidden = answerNav.hidden = empty;
        form.hidden = !authorized;
        send.hidden = send.disabled = Boolean(pending);
        question.readOnly = Boolean(pending);
        cancel.hidden = !pending;
        transcript.setAttribute("aria-busy", String(Boolean(pending)));
        form.setAttribute("aria-busy", String(Boolean(pending)));
    }

    /** Update the question form when Ask opens or this browser's keys change.
     * @returns {Promise<AskAccess|null>} The server's decision, or null for an inactive panel, superseded check or failed request.
     */
    async function refreshAccess() {
        if (!active) return null;
        accessRead?.abort();
        const read = new AbortController();
        accessRead = read;
        try {
            const response = await request("/api/ask/status", {cache:"no-store",signal:read.signal});
            if (!response.ok) throw new Error("Could not check Ask access.");
            const access = await response.json();
            if (read.signal.aborted) return null;
            authorized = access.enabled && access.authorized;
            enterKey.hidden = !access.enabled || authorized;
            retry.hidden = true;
            if (!pending) status.textContent = !access.enabled ? "Ask EOLabs is not enabled on this site." :
                authorized ? "" : "Enter an EOLab key with Ask access to ask a question.";
            return access;
        } catch (error) {
            if (read.signal.aborted) return null;
            authorized = false;
            enterKey.hidden = true;
            retry.hidden = false;
            status.textContent = "Could not check Ask access. Check your connection and try again.";
            return null;
        } finally {
            if (accessRead === read && !read.signal.aborted) {
                updateControls();
                if (doc.activeElement === doc.querySelector("#ask-move")) {
                    const target = authorized ? question : enterKey.hidden ? retry : enterKey;
                    if (!target.hidden) target.focus({preventScroll:true});
                }
            }
        }
    }

    /** Keep the map commands current while the conversation is visible. @returns {void} */
    function refreshDatasets() {
        if (active) for (const update of datasetUpdates) update();
    }

    /** Put the map action before the independent Catalog button for a numbered dataset.
     * @param {AskReference} ref Verified dataset recommendation.
     * @param {number} number Citation number in this answer.
     * @param {HTMLButtonElement} catalog Button that opens the dataset details.
     * @returns {HTMLElement} Dataset heading, paired actions and local map error.
     */
    function createDatasetRow(ref, number, catalog) {
        const row = doc.createElement("div");
        row.className = "ask-dataset";
        const heading = doc.createElement("h4");
        const citation = doc.createElement("span");
        citation.textContent = "[" + number + "]";
        heading.append(citation, " " + ref.title);
        const actions = doc.createElement("div");
        actions.className = "ask-dataset-actions";
        actions.setAttribute("role", "group");
        actions.setAttribute("aria-label", ref.title);
        const map = doc.createElement("button");
        map.type = "button";
        map.className = "secondary-button ask-map-action";
        catalog.textContent = "View in Catalog";
        catalog.setAttribute("aria-label", "View in Catalog — " + ref.title);
        actions.append(map, catalog);
        const error = doc.createElement("p");
        error.setAttribute("role", "alert");
        row.append(heading, actions, error);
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
            map.setAttribute("aria-label", action === "reveal" ? "On map — show " + ref.title + " in Map layers"
                : map.textContent + " — " + ref.title);
            map.setAttribute("aria-busy", String(action === "adding"));
            map.setAttribute("aria-disabled", String(action === "adding" || action === "on-map"));
        }
        map.addEventListener("click", async () => {
            const action = map.dataset.action;
            if (action !== "add" && action !== "reveal") return;
            adding = action === "add";
            error.textContent = "";
            updateMapAction();
            try { await openReference(ref, map, action); }
            catch (failure) { error.textContent = failure.message || "Could not open this layer. Try again."; }
            finally { adding = false; updateMapAction(); }
        });
        datasetUpdates.push(updateMapAction);
        updateMapAction();
        return row;
    }

    /** Append a question or an empty answer that will fill as text arrives.
     * @param {string} speaker Visible speaker name.
     * @param {HTMLElement} content Plain question or Markdown container.
     * @returns {HTMLElement} Section to track while the request is in progress.
     */
    function appendMessage(speaker, content) {
        const section = doc.createElement("section");
        const heading = doc.createElement("h3");
        heading.textContent = speaker;
        section.append(heading, content);
        transcript.append(section);
        return section;
    }

    /** Add map and tool actions only for citations confirmed by the server.
     * @param {HTMLElement} section Completed assistant answer.
     * @param {AskReference[]} references Sources in citation order.
     * @returns {void}
     */
    function appendReferences(section, references) {
        references.forEach((ref, index) => {
            const button = doc.createElement("button");
            button.type = "button";
            button.className = "secondary-button";
            button.addEventListener("click", async () => {
                button.disabled = true;
                try { await openReference(ref, button, "open"); }
                catch (error) { status.textContent = error.message || "This recommendation is no longer available."; }
                finally { button.disabled = false; }
            });
            if (ref.kind === "dataset") {
                section.append(createDatasetRow(ref, index + 1, button));
            } else {
                button.textContent = "[" + (index + 1) + "] Open tool · " + ref.title;
                section.append(button);
            }
        });
    }

    /** Submit one question and keep the input available for retry on failure.
     * @param {SubmitEvent} event Native form submission.
     * @returns {Promise<void>}
     */
    async function submit(event) {
        event.preventDefault();
        const text = question.value.trim();
        if (!authorized || pending || !text) return;
        const turn = new AbortController();
        pending = turn;
        const prompt = doc.createElement("p");
        prompt.textContent = text;
        const content = doc.createElement("div");
        content.className = "ask-markdown";
        const user = appendMessage("You", prompt);
        const answer = appendMessage("Ask EOLabs", content);
        updateControls();
        status.textContent = "Looking up data and tools…";
        navigation.begin(answer);
        question.focus({preventScroll:true});
        try {
            const response = await request("/api/ask/messages", {
                method:"POST", cache:"no-store", signal:turn.signal,
                headers:{"Content-Type":"application/json","X-EOLab-Ask":"1"},
                body:JSON.stringify({question:text,history:history.slice(-12),workspace:workspace()}),
            });
            if (!response.ok) {
                const {detail} = await response.json();
                const message = typeof detail === "string" ? detail : "Could not answer this question.";
                throw Object.assign(new Error(message), {status:response.status});
            }
            const reply = await readAnswer(response, preview => {
                if (turn.signal.aborted) return;
                const progress = preview ? "Writing answer…" : "Looking up data and tools…";
                if (status.textContent !== progress) status.textContent = progress;
                renderAskMarkdown(content, preview);
                navigation.update();
            });
            turn.signal.throwIfAborted();
            renderAskMarkdown(content, reply.answer);
            appendReferences(answer, reply.references);
            history.push({role:"user",text}, {role:"assistant",text:reply.answer});
            question.value = "";
            status.textContent = "";
            navigation.finish();
        } catch (error) {
            user.remove();
            answer.remove();
            navigation.discard();
            if (error.status === 403) { authorized = false; enterKey.hidden = false; }
            if (error.status === 503) retry.hidden = false;
            status.textContent = turn.signal.aborted ? "Question cancelled." : error.message || "Could not reach Ask EOLabs.";
        } finally {
            const stopped = doc.activeElement === cancel;
            pending = null;
            updateControls();
            if (stopped && active && authorized) question.focus({preventScroll:true});
        }
    }

    for (const starter of greeting.querySelectorAll("button")) {
        starter.addEventListener("click", () => {
            question.value = starter.textContent;
            form.requestSubmit();
        }, options);
    }
    question.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            form.requestSubmit();
        }
    }, options);
    form.addEventListener("submit", submit, options);
    cancel.addEventListener("click", () => pending?.abort(), options);
    enterKey.addEventListener("click", () => void unlock(() => question.focus({preventScroll:true})), options);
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
        /** Stop in-flight requests when the map is disposed. @returns {void} */
        destroy() {
            active = false;
            listeners.abort();
            accessRead?.abort();
            pending?.abort();
            navigation.destroy();
        },
    };
}

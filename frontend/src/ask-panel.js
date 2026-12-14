/** Present key-protected dataset and tool recommendations within the current map. */
import {getAskMarkdownText, renderAskMarkdown} from "./ask-markdown.js";
import {initializeAskNavigation} from "./ask-navigation.js";

/** @typedef {{kind:"dataset",id:string,title:string,collection:string}|{kind:"model"|"browser",id:string,title:string,version?:string}} AskReference */
/** @typedef {"add"|"adding"|"reveal"|"on-map"|null} DatasetAction Map command or status, or null for Catalog only. */
/** @typedef {{collection:string,id:string,position:number}} ShownDataset Catalog identity and one-based citation number in a completed answer. */
/** @typedef {{role:"user",text:string}|{role:"assistant",text:string,datasets?:ShownDataset[]}} AskMessage */
/** @typedef {{enabled:boolean,authorized:boolean}} AskAccess */
/** @typedef {{layers:string[],area:string|null,catalog:boolean,histogram:boolean,inspect_point:boolean,run_models:boolean,model_ids:readonly string[]|null}} AskWorkspace */

const retryQuestion = "Couldn’t get an answer. Your question is still here. Try sending it again.";
const maxHistoryMessages = 12;
const maxDatasetsPerAnswer = 8;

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
            if (done) throw new Error("The answer was interrupted.");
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

/** Bind a private, in-memory conversation to the floating AskEO window.
 * Completed answers can be copied with their references. If clipboard access fails,
 * offer the same text for manual copying while the conversation is still open.
 * @param {Document} doc Map document containing the Ask page.
 * @param {Object} options Actions provided by browser composition.
 * @param {()=>AskWorkspace} options.workspace Describe the map's current public context and available tools.
 * @param {(focusQuestion:()=>void)=>Promise<void>} options.unlock Open key entry and return focus after confirmed AskEO access.
 * @param {(ref:AskReference)=>DatasetAction} options.datasetAction Current map action for a verified dataset.
 * @param {(ref:AskReference,button:HTMLButtonElement,action:"open"|"add"|"reveal")=>Promise<void>} options.openReference
 *     Open the recommendation, add its dataset or reveal its existing layer.
 * @param {typeof fetch} [options.request] Same-origin HTTP transport.
 * @returns {{setActive:(active:boolean)=>void,refreshAccess:()=>Promise<AskAccess|null>,refreshDatasets:()=>void,resetContext:()=>void,clearConversation:()=>void,destroy:()=>void}} Panel lifecycle, map replacement and layer updates.
 */
export function initializeAskPanel(doc, {workspace, unlock, datasetAction, openReference, request = globalThis.fetch}) {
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
    const answerNav = doc.querySelector("#ask-answer-nav");
    let navigation = initializeAskNavigation(doc);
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

    /** Show key management and the question form only with access, and show Cancel during a request.
     * @returns {void}
     */
    function updateControls() {
        const empty = !transcript.children.length;
        greeting.hidden = !authorized || !empty;
        transcript.hidden = answerNav.hidden = empty;
        form.hidden = !authorized;
        manageKeys.hidden = !authorized;
        send.hidden = send.disabled = Boolean(pending);
        question.readOnly = Boolean(pending);
        cancel.hidden = !pending;
        transcript.setAttribute("aria-busy", String(Boolean(pending)));
        form.setAttribute("aria-busy", String(Boolean(pending)));
    }

    /** Refresh key entry and the question form when AskEO opens or this browser's keys change.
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
            authorized = access.enabled && access.authorized;
            enterKey.hidden = !access.enabled || authorized;
            retry.hidden = true;
            if (!pending) status.textContent = !access.enabled ? "AskEO is not enabled on this site." :
                authorized ? "" : "AskEO requires an access key.";
            return access;
        } catch (error) {
            if (read.signal.aborted) return null;
            authorized = false;
            enterKey.hidden = true;
            retry.hidden = false;
            status.textContent = "Couldn’t check AskEO access.";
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

    /** Keep the map action and any layer error beside the dataset's Catalog link.
     * @param {HTMLElement} row Numbered reference containing the dataset name.
     * @param {Extract<AskReference, {kind:"dataset"}>} ref Verified Catalog item.
     * @param {string} actionName Dataset name and, for repeated titles, its citation number.
     * @param {number} answerNumber Answer that recommended the dataset.
     * @returns {void}
     */
    function appendMapAction(row, ref, actionName, answerNumber) {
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
            adding = action === "add";
            error.textContent = "";
            updateMapAction();
            try { await openReference(ref, map, action); }
            catch (failure) { error.textContent = failure.message || "Couldn’t open this layer."; }
            finally { adding = false; updateMapAction(); }
        });
        datasetUpdates.push(updateMapAction);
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
     * @param {HTMLElement} content Formatted text without navigation or reference actions.
     * @param {AskReference[]} references Verified references in citation order.
     * @param {number} answerNumber One-based position in the visible conversation.
     * @returns {void}
     */
    function addCopyButton(byline, content, references, answerNumber) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "ask-copy";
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

    /** Show one row per verified reference and remember up to eight dataset positions for follow-ups.
     * Dataset names open Catalog independently of the map action. Each tool has a single Open button.
     * @param {HTMLElement} section Completed assistant answer.
     * @param {AskReference[]} references Sources in citation order.
     * @param {number} answerNumber One-based position in the visible conversation.
     * @returns {ShownDataset[]} Hints for matching future Catalog results on this map.
     */
    function appendReferences(section, references, answerNumber) {
        /** @type {ShownDataset[]} */
        const datasets = [];
        references.forEach((ref, index) => {
            const row = doc.createElement("div");
            row.className = "ask-reference";
            const citation = doc.createElement("span");
            citation.textContent = "[" + (index + 1) + "]";
            const button = doc.createElement("button");
            button.type = "button";
            row.append(citation, button);
            button.addEventListener("click", async () => {
                button.disabled = true;
                if (referenceError && status.textContent === referenceError) status.textContent = "";
                try { await openReference(ref, button, "open"); }
                catch (error) {
                    referenceError = error.message || "This recommendation is no longer available.";
                    status.textContent = referenceError;
                }
                finally { button.disabled = false; }
            });
            if (ref.kind === "dataset") {
                const sameTitle = references.some((other, position) =>
                    position !== index && other.kind === "dataset" && other.title === ref.title);
                const actionName = sameTitle ? ref.title + " " + citation.textContent : ref.title;
                row.setAttribute("role", "group");
                row.setAttribute("aria-label", actionName + ", answer " + answerNumber);
                button.className = "ask-catalog";
                button.textContent = ref.title;
                button.title = "View in Catalog";
                button.setAttribute("aria-label", actionName + " — View in Catalog, answer " + answerNumber);
                appendMapAction(row, ref, actionName, answerNumber);
                if (datasets.length < maxDatasetsPerAnswer) {
                    datasets.push({collection:ref.collection,id:ref.id,position:index + 1});
                }
            } else {
                button.className = "ask-tool";
                button.dataset.askTool = ref.id;
                button.setAttribute("aria-label", "Open " + ref.title);
                const title = doc.createElement("span");
                title.textContent = ref.title;
                const open = doc.createElement("span");
                open.className = "ask-open";
                open.textContent = "Open";
                button.append(title, open);
            }
            section.append(row);
        });
        return datasets;
    }

    /** Stream an answer and offer copying only after the final text and references arrive.
     * Keep only the last six completed exchanges for follow-ups.
     * Failed or cancelled questions stay in the input for retry.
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
        const {section:user} = appendMessage("You", prompt);
        const {section:answer, byline} = appendMessage("AskEO", content);
        byline.className = "ask-answer-heading";
        updateControls();
        status.textContent = "";
        showWaitingDots(content);
        const answerNumber = navigation.begin(answer);
        question.focus({preventScroll:true});
        try {
            const response = await request("/api/ask/messages", {
                method:"POST", cache:"no-store", signal:turn.signal,
                headers:{"Content-Type":"application/json","X-EOLab-Ask":"1"},
                body:JSON.stringify({question:text,history,workspace:workspace()}),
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
            renderAskMarkdown(content, reply.answer, reply.references.length);
            const datasets = appendReferences(answer, reply.references, answerNumber);
            addCopyButton(byline, content, reply.references, answerNumber);
            history.push({role:"user",text}, {
                role:"assistant", text:reply.answer, ...(datasets.length ? {datasets} : {}),
            });
            if (history.length > maxHistoryMessages) history.splice(0, 2);
            question.value = "";
            context.textContent = "";
            status.textContent = "";
            navigation.finish();
        } catch (error) {
            if (pending !== turn) return;
            user.remove();
            answer.remove();
            navigation.discard();
            if (error.status === 403) { authorized = false; enterKey.hidden = false; }
            status.textContent = turn.signal.aborted ? "Question cancelled." :
                error.status && error.message ? error.message : retryQuestion;
        } finally {
            if (pending === turn) {
                const stopped = doc.activeElement === cancel;
                pending = null;
                progress.textContent = "";
                updateControls();
                if (stopped && active && authorized) question.focus({preventScroll:true});
            }
        }
    }

    /** Start a new map conversation without removing answers the visitor can still read.
     * @returns {void}
     */
    function resetContext() {
        pending?.abort();
        if (history.length) context.textContent = "Map changed. Name the dataset again in your next question.";
        history.length = 0;
    }

    question.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            form.requestSubmit();
        }
    }, options);
    form.addEventListener("submit", submit, options);
    cancel.addEventListener("click", () => pending?.abort(), options);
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
        resetContext,
        /** Clear this tab’s conversation, including any manual copy, after the browser forgets its keys.
         * @returns {void}
         */
        clearConversation() {
            accessRead?.abort();
            authorized = false;
            resetContext();
            pending = null;
            datasetUpdates.length = 0;
            referenceError = "";
            copyDialog.close();
            copyText.value = question.value = context.textContent = progress.textContent = status.textContent = "";
            navigation.destroy();
            transcript.replaceChildren();
            navigation = initializeAskNavigation(doc);
            navigation.refresh();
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

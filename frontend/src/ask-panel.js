/** Present key-protected dataset and tool recommendations within the current map. */

/** @typedef {{kind:"dataset"|"model"|"browser",id:string,title:string,collection?:string,version?:string}} AskReference */
/** @typedef {"add"|"adding"|"reveal"|"on-map"|null} DatasetAction Map command or status, or null for Catalog only. */
/** @typedef {{role:"user"|"assistant",text:string}} AskMessage */
/** @typedef {{enabled:boolean,authorized:boolean}} AskAccess */
/** @typedef {{layers:string[],area:string|null,catalog:boolean,histogram:boolean,inspect_point:boolean,run_models:boolean,model_ids:readonly string[]|null}} AskWorkspace */

/** Bind a private, in-memory conversation to the existing right-hand task panel.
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
        form.hidden = !authorized;
        send.disabled = Boolean(pending);
        question.readOnly = Boolean(pending);
        cancel.hidden = !pending;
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
            if (accessRead === read) updateControls();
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

    /** Add one visible message and buttons for the server's verified references.
     * @param {AskMessage} message The question or finished answer.
     * @param {AskReference[]} [references] Sources matching the numbered references in the answer.
     * @returns {void}
     */
    function appendMessage(message, references = []) {
        const section = doc.createElement("section");
        const heading = doc.createElement("h3");
        heading.textContent = message.role === "user" ? "You" : "Ask EOLabs";
        const paragraph = doc.createElement("p");
        paragraph.textContent = message.text;
        section.append(heading, paragraph);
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
        transcript.append(section);
        history.push(message);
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
        updateControls();
        status.textContent = "Looking up data and tools…";
        try {
            const response = await request("/api/ask/messages", {
                method:"POST", cache:"no-store", signal:turn.signal,
                headers:{"Content-Type":"application/json","X-EOLab-Ask":"1"},
                body:JSON.stringify({question:text,history:history.slice(-12),workspace:workspace()}),
            });
            const reply = await response.json();
            if (turn.signal.aborted) return;
            if (!response.ok) {
                if (response.status === 403) { authorized = false; enterKey.hidden = false; }
                if (response.status === 503) retry.hidden = false;
                throw new Error(typeof reply.detail === "string" ? reply.detail : "Could not answer this question.");
            }
            appendMessage({role:"user",text});
            appendMessage({role:"assistant",text:reply.answer}, reply.references);
            question.value = "";
            status.textContent = "Answer received.";
        } catch (error) {
            status.textContent = turn.signal.aborted ? "Question cancelled." : error.message || "Could not reach Ask EOLabs.";
        } finally {
            pending = null;
            updateControls();
            if (active && authorized) question.focus();
        }
    }

    form.addEventListener("submit", submit);
    cancel.addEventListener("click", () => pending?.abort());
    enterKey.addEventListener("click", () => void unlock(() => question.focus()));
    retry.addEventListener("click", refreshAccess);
    return {
        /** Refresh layer actions and check access when Ask becomes the visible task.
         * @param {boolean} next Whether this panel is visible.
         * @returns {void}
         */
        setActive(next) {
            if (active === next) return;
            active = next;
            if (active) {
                refreshDatasets();
                void refreshAccess();
            } else accessRead?.abort();
        },
        refreshAccess,
        refreshDatasets,
        /** Stop in-flight requests when the map is disposed. @returns {void} */
        destroy() { active = false; accessRead?.abort(); pending?.abort(); },
    };
}

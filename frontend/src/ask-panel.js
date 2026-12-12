/** Present key-protected dataset and tool recommendations within the current map. */

/** @typedef {{kind:"dataset"|"model"|"browser",id:string,title:string,collection?:string,version?:string}} AskReference */
/** @typedef {{role:"user"|"assistant",text:string}} AskMessage */
/** @typedef {{enabled:boolean,authorized:boolean}} AskAccess */
/** @typedef {{layers:string[],area:string|null,catalog:boolean,histogram:boolean,inspect_point:boolean,run_models:boolean,model_ids:readonly string[]|null}} AskWorkspace */

/** Bind a private, in-memory conversation to the existing right-hand task panel.
 * @param {Document} doc Map document containing the Ask page.
 * @param {Object} options Actions provided by browser composition.
 * @param {()=>AskWorkspace} options.workspace Describe the map's current public context and available tools.
 * @param {(focusQuestion:()=>void)=>Promise<void>} options.unlock Open key entry and return focus after confirmed Ask access.
 * @param {(ref:AskReference,button:HTMLElement)=>Promise<void>} options.openReference Open a verified result through its owning UI.
 * @param {typeof fetch} [options.request] Same-origin HTTP transport.
 * @returns {{setActive:(active:boolean)=>void,refreshAccess:()=>Promise<AskAccess|null>,destroy:()=>void}} Panel lifecycle hooks.
 */
export function initializeAskPanel(doc, {workspace, unlock, openReference, request = globalThis.fetch}) {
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
            button.textContent = "[" + (index + 1) + "] " + (ref.kind === "dataset" ? "View in Catalog" : "Open tool") + " · " + ref.title;
            button.addEventListener("click", async () => {
                button.disabled = true;
                try { await openReference(ref, button); }
                catch (error) { status.textContent = error.message || "This recommendation is no longer available."; }
                finally { button.disabled = false; }
            });
            section.append(button);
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
        /** Recheck access when Ask becomes the visible task.
         * @param {boolean} next Whether this panel is visible.
         * @returns {void}
         */
        setActive(next) {
            if (active === next) return;
            active = next;
            if (active) void refreshAccess();
            else accessRead?.abort();
        },
        refreshAccess,
        /** Stop in-flight requests when the map is disposed. @returns {void} */
        destroy() { active = false; accessRead?.abort(); pending?.abort(); },
    };
}

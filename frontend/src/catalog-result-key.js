/**
 * Build the inline key field and request instructions for a protected operation.
 * @param {Document} doc Owning document.
 * @param {string} id Unique result ID prefix.
 * @param {string} name Dataset name shown in catalog results.
 * @param {(block:string)=>Promise<string|null>} unlock Return guidance for unconfirmed access, or null after refreshing.
 * @param {string} [action] Requested use in the message to the administrator.
 * @param {string} [title] Disclosure label.
 * @param {string} [datasetName] Catalog name for key requests when the displayed name includes map aliases.
 * @returns {{panel:HTMLDetailsElement, label:HTMLElement, instructions:HTMLElement, entry:HTMLFormElement, field:HTMLTextAreaElement,
 * message:HTMLElement, setTarget:(displayName:string,heading:string,requestName?:string)=>void}} Result controls, status
 * and a way to refresh the displayed name without clearing a key in progress.
 */
export function createCatalogResultKeyEntry(doc, id, name, unlock, action = "view", title = "Enter access key", datasetName = name) {
    const label = doc.createElement("div");
    label.className = "catalog-result-context catalog-key-context";
    const message = doc.createElement("span");
    message.id = id + "-key-message";
    message.setAttribute("role", "status");
    message.textContent = "Access key required.";
    const help = doc.createElement("button");
    help.type = "button";
    help.className = "catalog-key-link";
    help.textContent = "How to get a key";
    help.setAttribute("aria-expanded", "false");
    const instructions = doc.createElement("div");
    instructions.id = id + "-key-help";
    instructions.className = "catalog-key-instructions";
    instructions.hidden = true;
    help.setAttribute("aria-controls", instructions.id);
    help.addEventListener("click", () => {
        instructions.hidden = !instructions.hidden;
        help.setAttribute("aria-expanded", String(!instructions.hidden));
    });
    const recipient = doc.createElement("p");
    recipient.textContent = "Ask your catalog administrator for access.";
    const request = doc.createElement("p");
    const copy = doc.createElement("button");
    copy.type = "button";
    copy.className = "catalog-key-link";
    copy.textContent = "Copy request";
    const receipt = doc.createElement("span");
    receipt.setAttribute("role", "status");
    copy.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(request.textContent);
            receipt.textContent = "Request copied.";
        } catch {
            receipt.textContent = "Select the message above and copy it.";
        }
    });
    instructions.append(recipient, request, copy, receipt);
    label.append(message, help);

    const entry = doc.createElement("form");
    entry.className = "catalog-result-key-entry";
    const field = doc.createElement("textarea");
    field.rows = 1;
    field.wrap = "off";
    field.maxLength = 4096;
    field.autocomplete = "off";
    field.spellcheck = false;
    field.setAttribute("autocapitalize", "off");
    field.placeholder = "Access key";
    field.setAttribute("aria-describedby", message.id);
    const submit = doc.createElement("button");
    submit.type = "submit";
    submit.className = "catalog-result-unlock";
    submit.textContent = "Use key";
    entry.append(field, submit);
    field.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            entry.requestSubmit();
        }
    });
    entry.addEventListener("submit", async event => {
        event.preventDefault();
        if (field.readOnly) return;
        if (!field.value.trim()) {
            message.textContent = "Paste your complete key first.";
            field.focus();
            return;
        }
        submit.setAttribute("aria-disabled", "true");
        field.readOnly = true;
        message.textContent = "Checking key…";
        try {
            const warning = await unlock(field.value);
            field.value = "";
            if (warning) message.textContent = warning;
        } catch (error) {
            message.textContent = error.message;
        } finally {
            submit.setAttribute("aria-disabled", "false");
            field.readOnly = false;
        }
    });
    const panel = doc.createElement("details");
    panel.className = "catalog-key-panel";
    const summary = doc.createElement("summary");
    /** Keep the prompt and accessible names in sync while someone types a key.
     * @param {string} displayName Current name in the picker.
     * @param {string} heading Visible prompt.
     * @param {string} [requestName] Original dataset name for a request to the administrator.
     * @return {void}
     */
    function setTarget(displayName, heading, requestName = displayName) {
        summary.textContent = heading;
        summary.setAttribute("aria-label", heading.includes(displayName) ? heading : heading + " for " + displayName);
        field.setAttribute("aria-label", "Access key for " + displayName);
        request.textContent = "Could you send me a catalog key to " + action + " “" + requestName + "”?";
        receipt.textContent = "";
    }
    setTarget(name, title, datasetName);
    panel.append(summary, label, instructions, entry);
    panel.addEventListener("keydown", event => {
        if (event.key !== "Escape" || event.isComposing || !panel.open) return;
        event.preventDefault();
        event.stopPropagation();
        panel.open = false;
        summary.focus();
    });
    return {panel, label, instructions, entry, field, message, setTarget};
}

/** Supply Catalog key and retry controls without passing credentials into a calculation draft.
 * @param {Document} doc Owning document.
 * @param {string} id Unique input prefix.
 * @param {(block:string)=>Promise<string|null>} unlock Redeem a key and refresh current choices.
 * @param {()=>Promise<void>} retry Recheck analysis access without redeeming another key.
 * @returns {{element:HTMLElement,update:(sources:Map<string,Object>)=>void}} Stable controls for this input.
 */
export function createAnalysisAccessControls(doc, id, unlock, retry) {
    const element = doc.createElement("div");
    const status = doc.createElement("div");
    status.setAttribute("role", "status");
    status.tabIndex = -1;
    const retryButton = doc.createElement("button");
    retryButton.type = "button";
    retryButton.className = "catalog-key-link";
    retryButton.textContent = "Retry access check";
    retryButton.addEventListener("click", () => { status.focus(); void retry(); });
    element.append(status, retryButton);
    const entries = new Map();
    let current, outcomeKey, sequence = 0;
    /** Keep fields intact during ordinary draft edits and report only confirmed changes.
     * @param {Map<string,Object>} sources Current raster choices by original identity.
     * @returns {void}
     */
    function update(sources) {
        const previous = current;
        current = sources;
        const failed = [...sources.values()].some(source => source.analysisCheckFailed);
        const checking = [...sources.values()].some(source => source.analysisAccessPending);
        retryButton.hidden = !failed;
        if (checking || failed || !sources.has(outcomeKey) || previous?.get(outcomeKey)?.label !== sources.get(outcomeKey)?.label) {
            outcomeKey = null;
            status.textContent = failed ? "Couldn’t check analysis access." : checking ? "Checking analysis access…" : "";
        }
        for (const [key, entry] of entries) {
            const source = sources.get(key);
            if (source?.analysisKeyRequired || (source?.analysisAccessPending && entry.panel.open && !entry.field.readOnly)) {
                if (source.label !== previous.get(key)?.label) {
                    entry.setTarget(source.label, "Enter analysis key · " + source.label, source.sourceName);
                }
                continue;
            }
            if (entry.panel.contains(doc.activeElement)) status.focus({preventScroll: true});
            entry.panel.remove();
            entries.delete(key);
        }
        for (const [key, source] of sources) {
            if (!source.analysisKeyRequired || entries.has(key)) continue;
            const entry = createCatalogResultKeyEntry(doc, id + "-" + ++sequence, source.label, async block => {
                const warning = await unlock(block);
                if (warning) return warning;
                const result = current.get(key);
                if (!result || result.analysisCheckFailed || result.analysisAccessPending) return null;
                outcomeKey = key;
                status.textContent = result.available === false
                    ? `Access saved. ${result.label} · ${result.analysisRestriction}.`
                    : `Analysis allowed for ${result.label} in this browser.`;
                element.hidden = false;
                if (status === doc.activeElement && entries.has(key)) {
                    const next = entries.get(key);
                    next.panel.open = true;
                    next.field.focus({preventScroll: true});
                }
                return null;
            }, "analyze", "Enter analysis key · " + source.label, source.sourceName);
            entries.set(key, entry);
            element.append(entry.panel);
        }
        element.hidden = !entries.size && !failed && !checking && !outcomeKey && status !== doc.activeElement;
    }
    return {element, update};
}

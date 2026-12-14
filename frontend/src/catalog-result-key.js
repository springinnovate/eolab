/**
 * Build the inline key field and request instructions for a locked catalog result.
 * @param {Document} doc Owning document.
 * @param {string} id Unique result ID prefix.
 * @param {string} name Dataset name shown in catalog results.
 * @param {(block:string)=>Promise<string|null>} unlock Return guidance for unconfirmed access, or null after refreshing.
 * @returns {{label:HTMLElement, instructions:HTMLElement, entry:HTMLFormElement, field:HTMLTextAreaElement,
 * message:HTMLElement}} Result controls and status for reporting the server's access decision.
 */
export function createCatalogResultKeyEntry(doc, id, name, unlock) {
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
    request.textContent = "Could you send me a catalog key to view “" + name + "”?";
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
    field.setAttribute("aria-label", "Access key for " + name);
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
    return {label, instructions, entry, field, message};
}

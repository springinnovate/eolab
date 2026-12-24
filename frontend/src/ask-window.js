/**
 * Let AskEO use the right side of the workbench until the user returns to a tool.
 * Minimizing keeps the active conversation, draft and current answer available on the map.
 * @param {Document} doc Workbench controls.
 * @param {Object} options Workbench and conversation callbacks.
 * @param {()=>void} options.onLaunch Make room for the reader without discarding tool state.
 * @param {()=>void} options.onBack Reveal the tool directory and focus its AskEO command.
 * @param {(active:boolean)=>void} options.onActiveChange Start or stop the conversation's access checks.
 * @param {()=>void} options.returnFocus Focus an available launcher after closing AskEO.
 * @returns {{minimize:()=>void,minimizeForMap:(button:HTMLButtonElement)=>void,restore:()=>boolean,close:()=>void,destroy:()=>void}} Reader lifecycle for tool changes, source visits and map shutdown.
 */
export function initializeAskWindow(doc, {onLaunch, onBack, onActiveChange, returnFocus}) {
    const panel = doc.querySelector("#ask-eolab-page");
    const launcher = doc.querySelector("#open-ask-eolab");
    const back = doc.querySelector("#ask-back-tools");
    const sizeButton = doc.querySelector("#ask-size");
    const minimizeButton = doc.querySelector("#ask-minimize");
    const restoreButton = doc.querySelector("#ask-restore");
    const sharing = doc.querySelector("#ask-sharing");
    const listeners = new AbortController();
    const options = {signal:listeners.signal};
    /** @type {HTMLButtonElement|null} */
    let mapRecommendation = null;

    /** Switch between standard and wide reading without moving focus. @returns {void} */
    function toggleSize() {
        const expand = sizeButton.dataset.expanded !== "true";
        sizeButton.dataset.expanded = String(expand);
        sizeButton.title = expand ? "Return AskEO to standard width" : "Expand AskEO";
        sizeButton.setAttribute("aria-label", sizeButton.title);
    }

    /** Replace the active tool with the reader. Leave focus to the initiating command.
     * @returns {HTMLButtonElement|null} Originating recommendation if it still belongs to this answer.
     */
    function show() {
        onLaunch();
        restoreButton.hidden = true;
        panel.showPopover();
        launcher.setAttribute("aria-expanded", "true");
        const origin = mapRecommendation;
        mapRecommendation = null;
        return origin && panel.contains(origin) ? origin : null;
    }

    /** Yield the right side to a tool without moving focus or cancelling an answer. @returns {void} */
    function minimize() {
        if (!panel.matches(":popover-open")) return;
        panel.hidePopover();
        launcher.setAttribute("aria-expanded", "false");
        restoreButton.hidden = false;
    }

    /** Return from a source only while the user still has the conversation open.
     * @returns {boolean} Whether the caller can focus a control in the reader.
     */
    function restore() {
        if (!restoreButton.hidden) show();
        return panel.matches(":popover-open");
    }

    /** Dismiss the reader and its restore button without discarding the conversation. @returns {void} */
    function close() {
        if (restoreButton.hidden && !panel.matches(":popover-open")) return;
        mapRecommendation = null;
        const hadFocus = panel.contains(doc.activeElement) || doc.activeElement === restoreButton;
        minimize();
        restoreButton.hidden = true;
        onActiveChange(false);
        if (hadFocus) returnFocus();
    }

    launcher.addEventListener("click", () => {
        const active = !restoreButton.hidden || panel.matches(":popover-open");
        const origin = show();
        const form = doc.querySelector("#ask-form");
        (origin ?? (active && !form.hidden ? doc.querySelector("#ask-question") : back)).focus({preventScroll:true});
        if (!active) onActiveChange(true);
    }, options);
    back.addEventListener("click", () => {
        minimize();
        onBack();
    }, options);
    sizeButton.addEventListener("click", toggleSize, options);
    minimizeButton.addEventListener("click", () => {
        minimize();
        restoreButton.focus({preventScroll:true});
    }, options);
    restoreButton.addEventListener("click", () => {
        (show() ?? minimizeButton).focus({preventScroll:true});
    }, options);
    doc.querySelector("#ask-close").addEventListener("click", close, options);
    for (const target of [panel, restoreButton]) {
        target.addEventListener("keydown", event => {
            if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
            event.stopPropagation();
            if (target === panel && sharing.open) {
                if (sharing.contains(doc.activeElement)) sharing.querySelector("summary").focus();
                sharing.open = false;
            } else close();
        }, options);
    }
    return {
        minimize, restore, close,
        /** Return to the clicked recommendation after an explicit handoff to a map tool.
         * @param {HTMLButtonElement} button Recommendation that opened the tool.
         * @returns {void}
         */
        minimizeForMap(button) {
            mapRecommendation = button;
            minimize();
        },
        /** Remove launch and keyboard handlers when the map unloads. @returns {void} */
        destroy() {
            close();
            listeners.abort();
        },
    };
}

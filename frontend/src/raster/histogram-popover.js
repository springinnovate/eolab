/** Identify each popover independently when several distributions are displayed. */
let nextPopover = 0;

/** Create a light-dismiss dialog and the text button that anchors it to a histogram.
 * @param {Document} doc Owning document.
 * @param {string} caption Visible action.
 * @param {string} name Accessible dialog name.
 * @return {{trigger:HTMLButtonElement,panel:HTMLDivElement}} Mount both in the owning chart.
 */
export function createHistogramPopover(doc, caption, name) {
    const trigger = doc.createElement("button");
    trigger.type = "button";
    trigger.className = "histogram-text-action";
    trigger.textContent = caption;
    trigger.setAttribute("aria-haspopup", "dialog");
    const panel = doc.createElement("div");
    panel.popover = "auto";
    panel.id = "histogram-popover-" + ++nextPopover;
    trigger.setAttribute("aria-controls", panel.id);
    trigger.setAttribute("aria-expanded", "false");
    panel.addEventListener("beforetoggle", event => trigger.setAttribute("aria-expanded", String(event.newState === "open")));
    panel.className = "histogram-popover";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", name);
    trigger.popoverTargetElement = panel;
    /** Dismiss this dialog before Escape can close the surrounding map task.
     * @param {KeyboardEvent} event Key pressed on the trigger or in the dialog.
     * @return {void}
     */
    const dismiss = event => {
        if (event.key !== "Escape" || !panel.matches(":popover-open")) return;
        event.preventDefault();
        event.stopPropagation();
        panel.hidePopover();
        trigger.focus({preventScroll: true});
    };
    panel.addEventListener("keydown", dismiss);
    trigger.addEventListener("keydown", dismiss);
    return {trigger, panel};
}

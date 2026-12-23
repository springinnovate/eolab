/** Catalog discovery, access and copy-specific map commands. */
import {createCatalogResultKeyEntry} from "./catalog-result-key.js";
import {catalogAccessHint, catalogKeyOutcome} from "./catalog-permissions.js";
import {catalogCopyLabel, catalogMapStatus, catalogMembership, catalogResultFacts} from "./catalog-result-presentation.js";

/**
 * Create a native command for a dataset or one of its map copies.
 * @param {Document} doc Owning document.
 * @param {string} className Presentation class.
 * @param {string} label Visible action name.
 * @return {HTMLButtonElement} Button ready for its command.
 */
function resultButton(doc, className, label) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    return button;
}

/**
 * Build a result with a direct path to metadata and independent map commands.
 * @param {Object} options Result identity, presentation and interaction boundaries.
 * @param {Object} options.item Catalog Item represented by the row.
 * @param {ReturnType<typeof import("./catalog-result-presentation.js").buildCatalogResultPresentation>} options.presentation Display identity.
 * @param {string} options.id Unique DOM ID prefix.
 * @param {(item:Object,button:HTMLButtonElement)=>void} options.onDetails Open this Item's inspector.
 * @param {(item:Object)=>void} options.onAdd Add without changing inspection.
 * @param {(item:Object,key:string)=>void} options.onRemove Remove the named copy with Undo.
 * @param {(block:string,item:Object)=>Promise<string|null>} options.onUnlock Redeem a key or report unconfirmed access.
 * @param {(key:string)=>void} options.onReveal Locate a retained layer without changing visibility.
 * @param {(item:Object,key:string)=>void} options.onStyle Open the selected copy's editor.
 * @param {(item:Object,key:string)=>void} options.onZoom Fit the dataset extent for the selected copy.
 * @param {Document} [options.documentContext=document] Owning document.
 * @return {{item:Object,element:HTMLDivElement,detailsButton:HTMLButtonElement,showKeyResult:(moveFocus:boolean,previous?:Object)=>void,
 * resumeKeyEntry:(field:HTMLTextAreaElement,moveFocus:boolean)=>void,
 * update:(state:import("./catalog-map-actions.js").CatalogMapActionState,canReveal:boolean)=>void}} Mounted row and update controls.
 */
export function createCatalogResultView({
    item, presentation, id, onDetails, onAdd, onRemove, onUnlock, onStyle, onZoom, onReveal,
    documentContext: doc = document,
}) {
    const {filename, fullTitle, context, datasetType} = presentation;
    const element = doc.createElement("div");
    element.className = "catalog-result";
    element.setAttribute("role", "group");
    element.setAttribute("aria-label", fullTitle);

    const detailsButton = resultButton(doc, "catalog-result-details", "");
    detailsButton.dataset.type = datasetType ?? "";
    detailsButton.setAttribute("aria-label", presentation.accessibleLabel);
    detailsButton.setAttribute("aria-controls", "catalog-item-inspector");
    detailsButton.setAttribute("aria-pressed", "false");
    detailsButton.title = `Dataset details for ${fullTitle}`;
    detailsButton.addEventListener("click", () => onDetails(item, detailsButton));
    const title = doc.createElement("strong");
    title.className = "catalog-result-name";
    title.textContent = filename;
    const facts = doc.createElement("span");
    facts.className = "catalog-result-context";
    facts.id = `${id}-facts`;
    const [spatial, period] = catalogResultFacts(item);
    facts.textContent = [datasetType, context ?? spatial].filter(Boolean).join(" · ");
    if (period) {
        const date = doc.createElement("span");
        date.className = "catalog-result-period";
        date.classList.toggle("is-range", period.includes(" – "));
        date.textContent = ` ${period}`;
        facts.append(date);
    }
    detailsButton.setAttribute("aria-describedby", facts.id);
    detailsButton.append(title, facts);
    element.append(detailsButton);

    const access = item.properties?.["eolab:license-access"];
    const keyEntry = access?.view === "key_required" && access.allowed?.view !== true
        ? createCatalogResultKeyEntry(doc, id, [filename, context].filter(Boolean).join(" · "),
            block => onUnlock(block, item))
        : null;
    const hint = catalogAccessHint(item);
    if (keyEntry) {
        element.append(keyEntry.panel);
    } else if (hint) {
        const accessLabel = doc.createElement("small");
        accessLabel.className = "catalog-result-access";
        accessLabel.textContent = hint;
        element.append(accessLabel);
    }
    const actions = doc.createElement("div");
    actions.className = "catalog-result-actions";
    const onMap = doc.createElement("span");
    onMap.className = "catalog-result-on-map";
    const reveal = resultButton(doc, "catalog-result-reveal", "");
    reveal.setAttribute("aria-controls", "eomap-map-layers-region");
    reveal.addEventListener("click", () => {
        if (!reveal.hidden) onReveal(reveal.dataset.layerKey);
    });

    const addButton = resultButton(doc, "catalog-result-add", "Add to map");
    addButton.setAttribute("aria-describedby", `${id}-status`);
    addButton.addEventListener("click", () => {
        if (!addButton.hidden && addButton.getAttribute("aria-disabled") !== "true") onAdd(item);
    });

    const layerActions = resultButton(doc, "catalog-result-layer-actions", "•••");
    layerActions.title = `More actions for ${fullTitle}`;
    layerActions.setAttribute("aria-label", layerActions.title);
    layerActions.setAttribute("aria-expanded", "false");
    layerActions.setAttribute("aria-haspopup", "menu");
    const menu = doc.createElement("div");
    menu.id = `${id}-layer-actions`;
    menu.className = "catalog-result-layer-menu";
    menu.popover = "auto";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `Layer actions for ${fullTitle}`);
    layerActions.popoverTargetElement = menu;
    layerActions.setAttribute("aria-controls", menu.id);
    const heading = doc.createElement("strong");
    const choices = doc.createElement("div");
    choices.setAttribute("role", "none");
    const locate = resultButton(doc, "catalog-result-locate", "Show in Map layers");
    const zoom = resultButton(doc, "catalog-result-zoom", "Zoom to layer");
    const style = resultButton(doc, "catalog-result-style", "Style");
    const remove = resultButton(doc, "catalog-result-remove", "Remove from map");
    zoom.setAttribute("aria-controls", "map");
    style.setAttribute("aria-controls", "layer-style-editor");
    const operations = new Map([
        [locate, key => onReveal(key)],
        [zoom, key => onZoom(item, key)],
        [style, key => onStyle(item, key)],
        [remove, key => onRemove(item, key)],
    ]);
    const commands = [...operations.keys()];
    menu.append(heading, choices, ...commands);
    actions.append(addButton, layerActions, menu);
    const status = doc.createElement("p");
    status.id = `${id}-status`;
    status.className = "catalog-result-status visually-hidden";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");
    element.append(onMap, reveal, actions, status);

    /** @type {import("./catalog-map-actions.js").CatalogCopy[]} */
    let copies = [];
    let targetKey = null;
    let invoker = layerActions;
    const available = new Set();

    /** List eligible items in the active menu level. @return {HTMLButtonElement[]} Keyboard stops. */
    function menuItems() {
        return choices.hidden ? commands.filter(button => !button.hidden && !button.disabled) : Array.from(choices.children);
    }

    /**
     * Keep commands bound to the chosen key until dismissal, including through a reorder.
     * @param {import("./catalog-map-actions.js").CatalogCopy|undefined} copy Chosen copy, or show the chooser.
     * @return {void}
     */
    function showTarget(copy) {
        targetKey = copy?.key ?? null;
        heading.textContent = copy ? catalogCopyLabel(copy) : "Choose a layer in Map layers";
        choices.hidden = Boolean(copy);
        commands.forEach(button => {
            button.hidden = !copy || !available.has(button);
            if (copy) button.setAttribute("aria-label", `${button.textContent} for ${catalogCopyLabel(copy)}`);
        });
    }

    menu.addEventListener("beforetoggle", event => {
        const opening = event.newState === "open";
        layerActions.setAttribute("aria-expanded", String(opening));
        if (!opening) return;
        if (copies.length > 1) {
            choices.replaceChildren(...copies.map(copy => {
                const choice = resultButton(doc, "catalog-copy-choice", catalogCopyLabel(copy));
                choice.setAttribute("role", "menuitem");
                choice.tabIndex = -1;
                choice.addEventListener("click", () => {
                    showTarget(copy);
                    menuItems()[0]?.focus();
                });
                return choice;
            }));
        }
        showTarget(copies.length === 1 ? copies[0] : undefined);
        queueMicrotask(() => {
            if (menu.matches(":popover-open")) menuItems()[0]?.focus();
        });
    });
    operations.forEach((run, button) => {
        button.setAttribute("role", "menuitem");
        button.tabIndex = -1;
        button.addEventListener("click", () => {
            const key = targetKey;
            if (button.hidden || button.disabled || !copies.some(copy => copy.key === key)) return;
            menu.hidePopover();
            run(key);
        });
    });

    /**
     * Open the same command menu from the row, keyboard or visible trigger.
     * @param {Event} event Invocation within this row.
     * @return {void}
     */
    function openMenu(event) {
        if (layerActions.hidden || layerActions.disabled || menu.contains(event.target) || keyEntry?.entry.contains(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        invoker = element.contains(doc.activeElement) ? doc.activeElement : layerActions;
        menu.showPopover({source: layerActions});
    }
    layerActions.addEventListener("click", () => { invoker = layerActions; });
    element.addEventListener("contextmenu", openMenu);
    element.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
        if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") return openMenu(event);
        if (!menu.matches(":popover-open")) {
            if (event.target === layerActions && event.key === "ArrowDown") openMenu(event);
            return;
        }
        if (event.key === "Tab" || event.key === "Escape") {
            if (event.key === "Escape") event.preventDefault();
            event.stopPropagation();
            menu.hidePopover();
            invoker.focus({preventScroll: true});
        } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            const items = menuItems();
            const next = items.indexOf(doc.activeElement) + (event.key === "ArrowDown" ? 1 : -1);
            const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (next + items.length) % items.length;
            items[index]?.focus();
        }
    });

    return {
        item, element, detailsButton,
        /** Resume an unsent field interrupted by a different access change for this browser.
         * @param {HTMLTextAreaElement} field Field from the previous row for this exact Item.
         * @param {boolean} moveFocus No other control has taken focus since the search restarted.
         * @return {void}
         */
        resumeKeyEntry(field, moveFocus) {
            if (keyEntry && !field.readOnly) {
                keyEntry.panel.open = true;
                keyEntry.field.value = field.value;
                keyEntry.field.selectionStart = field.selectionStart;
                keyEntry.field.selectionEnd = field.selectionEnd;
            }
            if (moveFocus) (keyEntry?.field ?? detailsButton).focus({preventScroll: true});
        },
        /**
         * Report the refreshed Item's view permission after a key was accepted.
         * @param {boolean} moveFocus Restore keyboard focus to the next available action.
         * @param {Object} [previous] Original result before entering the key.
         * @return {void}
         */
        showKeyResult(moveFocus, previous = item) {
            const outcome = catalogKeyOutcome(previous, item);
            if (keyEntry) {
                keyEntry.message.textContent = outcome;
                keyEntry.panel.open = true;
            } else {
                status.textContent = outcome;
                status.classList.toggle("catalog-key-outcome", true);
                status.classList.toggle("visually-hidden", false);
            }
            if (moveFocus) (keyEntry?.field ?? (!addButton.hidden && !addButton.disabled ? addButton : detailsButton)).focus({preventScroll: true});
        },
        /**
         * Refresh membership without changing inspection, captured targets or unrelated focus.
         * @param {import("./catalog-map-actions.js").CatalogMapActionState} state Current per-Item actions.
         * @param {boolean} canReveal The visitor may open Map layers.
         * @return {void}
         */
        update(state, canReveal) {
            const {supported, retained, canRemove, canZoom, canStyle, pendingAction, feedback} = state;
            const focused = doc.activeElement;
            const wasInMenu = menu.contains(focused);
            const open = menu.matches(":popover-open");
            const changed = open && (copies.length !== state.copies.length || copies.some((copy, i) => {
                const current = state.copies[i];
                return copy.key !== current.key || copy.label !== current.label ||
                    copy.visible !== current.visible || copy.position !== current.position;
            }));
            copies = state.copies;
            const membership = catalogMembership(copies);
            onMap.hidden = !retained || canReveal;
            reveal.hidden = !retained || !canReveal;
            if (retained) {
                const [first] = copies;
                reveal.dataset.layerKey = first.key;
                reveal.title = `Show ${catalogCopyLabel(first)} in Map layers`;
                onMap.textContent = reveal.textContent = membership.replace(" · ", "\n");
                reveal.setAttribute("aria-label", `${membership} — ${reveal.title}`);
            }
            available.clear();
            if (canReveal) available.add(locate);
            if (retained) available.add(zoom);
            if (canStyle) available.add(style);
            if (supported && canRemove) available.add(remove);
            layerActions.hidden = !retained;
            layerActions.disabled = pendingAction !== null;
            if (open && (!retained || changed || pendingAction)) {
                menu.hidePopover();
                if (retained && wasInMenu) layerActions.focus({preventScroll: true});
            }
            if (!menu.matches(":popover-open")) showTarget(copies.length === 1 ? copies[0] : undefined);
            else if (targetKey) showTarget(copies.find(copy => copy.key === targetKey));
            addButton.hidden = retained || !supported || keyEntry !== null || Boolean(access && !access.allowed?.view);
            addButton.disabled = Boolean(access && !access.allowed?.view);
            addButton.setAttribute("aria-disabled", String(addButton.disabled || pendingAction !== null));
            addButton.setAttribute("aria-busy", String(pendingAction !== null));
            const addLabel = pendingAction?.buttonText ?? (feedback?.retryMap ? "Retry map" : "Add to map");
            addButton.textContent = addLabel.startsWith("Adding") ? "Adding…" : addLabel;
            addButton.title = `${addLabel}: ${fullTitle}`;
            addButton.setAttribute("aria-label", addButton.title);
            zoom.disabled = pendingAction !== null || !canZoom;
            zoom.title = canZoom ? "Zoom to the dataset’s extent." : "This dataset has no recorded extent.";
            style.disabled = remove.disabled = pendingAction !== null;
            if (retained && focused === addButton) {
                (canReveal ? reveal : layerActions).focus({preventScroll: true});
            } else if (!retained && (focused === reveal || focused === layerActions || wasInMenu)) {
                (addButton.hidden ? detailsButton : addButton).focus({preventScroll: true});
            } else if (retained && focused === reveal && !canReveal) {
                layerActions.focus({preventScroll: true});
            }
            const message = catalogMapStatus(item, state);
            status.classList.toggle("catalog-key-outcome", false);
            status.classList.toggle("visually-hidden", pendingAction !== null || feedback?.isError !== true);
            if (status.textContent !== message) status.textContent = message;
        },
    };
}

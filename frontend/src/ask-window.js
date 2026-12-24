/** Position the non-modal Ask window without taking over a map tool. */

/** @typedef {{x:number,y:number,width:number,height:number}} AskBox Window bounds in viewport pixels. */

/**
 * Fit AskEO beside the map panels and remember each window size and position until map teardown.
 * @param {Document} doc Map document containing the window, directory and restore buttons.
 * @param {object} options Host elements and actions provided by the map application.
 * @param {HTMLElement} options.leftPanel Space occupied on the left.
 * @param {HTMLElement} options.dock Space occupied at the right or bottom.
 * @param {()=>void} options.onLaunch Restore the task that opened the directory.
 * @param {(open:boolean)=>void} options.onActiveChange Activate on launch and deactivate on dismissal. Minimized conversations stay active.
 * @param {()=>void} options.returnFocus Focus the nearest visible launcher on dismissal.
 * @returns {{expandForAnswer:()=>void,setObstruction:(element:HTMLElement|null)=>void,restore:()=>boolean,
 * minimizeForMap:(button:HTMLButtonElement)=>void,close:()=>void,destroy:()=>void}} Position, minimize for map tools, restore, dismiss or release the window.
 */
export function initializeAskWindow(doc, {leftPanel, dock, onLaunch, onActiveChange, returnFocus}) {
    const view = doc.defaultView;
    const panel = doc.querySelector("#ask-eolab-page");
    const launcher = doc.querySelector("#open-ask-eolab");
    const move = doc.querySelector("#ask-move");
    const sizeButton = doc.querySelector("#ask-size");
    const minimize = doc.querySelector("#ask-minimize");
    const restore = doc.querySelector("#ask-restore");
    const listeners = new AbortController();
    const options = {signal:listeners.signal};
    const margin = 6, minWidth = 290, minHeight = 315;
    /** @type {"compact"|"expanded"} */
    let size = "compact";
    let expandOnSend = true;
    /** @type {HTMLButtonElement|null} Recommendation to refocus when returning from a map inspection. */
    let mapRecommendation = null;
    /** @type {Record<"compact"|"expanded", AskBox|null>} User placement for each size, or null to follow the map panels. */
    const placements = {compact:null, expanded:null};
    /** @type {AskBox} Current visible rectangle. */
    let box;
    /** @type {HTMLElement|null} Temporary reading surface opened from this window. */
    let obstruction = null;

    /** Fit the selected size between the panels or below the left panel when the gap is too narrow.
     * @returns {AskBox} Starting bounds before viewport constraints.
     */
    function initialBox() {
        const left = leftPanel.getBoundingClientRect();
        const right = dock.getBoundingClientRect();
        const bottomSheet = right.width > view.innerWidth * .8;
        const end = right.width && !bottomSheet ? right.left : view.innerWidth;
        const bottom = bottomSheet ? right.top - 8 : view.innerHeight - 28;
        const beside = left.width && end - left.right >= 414;
        const start = beside ? left.right : 0;
        const top = bottomSheet ? 12 : Math.max(65, Math.min(bottom - minHeight, beside ? 120 : left.bottom + 14));
        const width = Math.min(size === "expanded" ? 560 : 390, end - start - 24);
        const height = Math.min(size === "expanded" ? 640 : 454, bottom - top);
        return {x:Math.round((start + end - width) / 2), y:Math.round((top + bottom - height) / 2), width, height};
    }

    /** Keep the window reachable and leave room for a related visit without changing the saved placement.
     * @returns {void}
     */
    function place() {
        if (!panel.matches(":popover-open")) return;
        const proposed = placements[size] ?? initialBox();
        const right = view.innerWidth - margin;
        const bottom = view.innerHeight - margin;
        const width = Math.min(right - margin, Math.max(minWidth, proposed.width));
        const height = Math.min(bottom - margin, Math.max(minHeight, proposed.height));
        const preferredX = Math.min(right - width, Math.max(margin, proposed.x));
        const y = Math.min(bottom - height, Math.max(margin, proposed.y));
        const reading = obstruction?.getBoundingClientRect();
        const overlaps = reading && preferredX < reading.right && preferredX + width > reading.left &&
            y < reading.bottom && y + height > reading.top;
        const x = overlaps ? reading.right + margin : preferredX;
        if (overlaps && x + width > right) {
            minimizeWindow(panel.contains(doc.activeElement));
            return;
        }
        box = {x, y, width, height};
        Object.assign(panel.style, {left:x+"px", top:y+"px", width:width+"px", height:height+"px"});
    }

    /** Switch to the other size and restore its last placement without moving keyboard focus. @returns {void} */
    function toggleSize() {
        expandOnSend = false;
        size = size === "compact" ? "expanded" : "compact";
        sizeButton.dataset.expanded = String(size === "expanded");
        sizeButton.title = size === "expanded" ? "Use compact window" : "Expand AskEO";
        sizeButton.setAttribute("aria-label", size === "expanded" ? "Use compact window for AskEO" : "Expand AskEO");
        place();
    }

    /** Show the conversation at its last placement within the current viewport.
     * @returns {HTMLButtonElement|null} The original map recommendation when it is still in the conversation.
     */
    function showWindow() {
        obstruction = null;
        restore.hidden = true;
        panel.showPopover();
        launcher.setAttribute("aria-expanded", "true");
        place();
        const origin = mapRecommendation;
        mapRecommendation = null;
        return origin && panel.contains(origin) ? origin : null;
    }

    /** Keep the conversation active without interrupting a reader already focused elsewhere.
     * @param {boolean} [focusRestore=true] Move focus to Restore AskEO on manual minimization.
     * @returns {void}
     */
    function minimizeWindow(focusRestore = true) {
        panel.hidePopover();
        launcher.setAttribute("aria-expanded", "false");
        restore.hidden = false;
        if (focusRestore) restore.focus({preventScroll:true});
    }

    /** Dismiss the window or its restore button without clearing the conversation. @returns {void} */
    function close() {
        if (restore.hidden && !panel.matches(":popover-open")) return;
        mapRecommendation = null;
        const hadFocus = panel.contains(doc.activeElement) || doc.activeElement === restore;
        restore.hidden = true;
        panel.hidePopover();
        launcher.setAttribute("aria-expanded", "false");
        onActiveChange(false);
        if (hadFocus) returnFocus();
    }

    /** Resize from the dragged edges while keeping the opposite edges fixed.
     * @param {AskBox} origin Window bounds at the start of the gesture.
     * @param {string} edges One edge or two adjacent edges, such as "top left".
     * @param {number} dx Horizontal displacement in pixels.
     * @param {number} dy Vertical displacement in pixels.
     * @returns {AskBox} Requested bounds for placement within the viewport.
     */
    function resizeBox(origin, edges, dx, dy) {
        let {x, y} = origin;
        let right = x + origin.width;
        let bottom = y + origin.height;
        if (edges.includes("left")) x = Math.max(margin, Math.min(x + dx, right - minWidth));
        if (edges.includes("top")) y = Math.max(margin, Math.min(y + dy, bottom - minHeight));
        if (edges.includes("right")) right = Math.min(view.innerWidth - margin, right + dx);
        if (edges.includes("bottom")) bottom = Math.min(view.innerHeight - margin, bottom + dy);
        return {x, y, width:right - x, height:bottom - y};
    }

    /** Capture pointer drags and support arrow keys on the move and resize buttons.
     * @param {HTMLElement} handle Title button, edge or corner of the window.
     * @returns {void}
     */
    function bindHandle(handle) {
        const edges = handle.getAttribute("data-ask-resize");
        const pointerOnly = handle.tabIndex < 0;
        /** @type {{id:number,x:number,y:number,origin:AskBox}|null} */
        let drag = null;
        /** Move the window or resize it from this handle.
         * @param {AskBox} origin Rectangle at the start of the gesture.
         * @param {number} dx Horizontal displacement.
         * @param {number} dy Vertical displacement.
         * @returns {void}
         */
        function change(origin, dx, dy) {
            expandOnSend = false;
            if (edges) {
                placements[size] = resizeBox(origin, edges, dx, dy);
            } else {
                placements[size] = {...origin, x:origin.x + dx, y:origin.y + dy};
            }
            place();
        }
        handle.addEventListener("pointerdown", event => {
            if (!event.isPrimary || event.button !== 0) return;
            // Keep focus in the question field when dragging a non-focusable handle.
            if (pointerOnly) event.preventDefault();
            handle.setPointerCapture(event.pointerId);
            drag = {id:event.pointerId, x:event.clientX, y:event.clientY, origin:box};
        }, options);
        handle.addEventListener("pointermove", event => {
            if (drag?.id === event.pointerId) change(drag.origin, event.clientX - drag.x, event.clientY - drag.y);
        }, options);
        handle.addEventListener("lostpointercapture", () => { drag = null; }, options);
        if (pointerOnly) return;
        handle.addEventListener("keydown", event => {
            const step = event.shiftKey ? 32 : 8;
            const delta = {ArrowLeft:[-step,0], ArrowRight:[step,0], ArrowUp:[0,-step], ArrowDown:[0,step]}[event.key];
            if (!delta) return;
            event.preventDefault();
            event.stopPropagation();
            change(box, ...delta);
        }, options);
    }

    bindHandle(move);
    for (const handle of doc.querySelectorAll("[data-ask-resize]")) bindHandle(handle);
    launcher.addEventListener("click", () => {
        onLaunch();
        const active = !restore.hidden || panel.matches(":popover-open");
        const origin = showWindow();
        const form = doc.querySelector("#ask-form");
        (origin ?? (active && !form.hidden ? doc.querySelector("#ask-question") : move)).focus({preventScroll:true});
        if (!active) onActiveChange(true);
    }, options);
    move.addEventListener("dblclick", () => minimizeWindow(), options);
    sizeButton.addEventListener("click", toggleSize, options);
    minimize.addEventListener("click", () => minimizeWindow(), options);
    restore.addEventListener("click", () => {
        (showWindow() ?? minimize).focus({preventScroll:true});
    }, options);
    doc.querySelector("#ask-close").addEventListener("click", close, options);
    for (const target of [panel, restore]) {
        target.addEventListener("keydown", event => {
            if (event.key === "Escape" && !event.isComposing) {
                event.stopPropagation();
                close();
            }
        }, options);
    }
    view.addEventListener("resize", place, options);
    const observer = new view.ResizeObserver(place);
    observer.observe(leftPanel);
    observer.observe(dock);
    return {
        /** Leave a temporary reading surface clear while it is visible.
         * @param {HTMLElement|null} element Surface to avoid, or null to resume the usual placement.
         * @returns {void}
         */
        setObstruction(element) {
            obstruction = element;
            if (element) observer.observe(element);
            place();
        },
        /** Show a minimized conversation on Back without reopening an explicitly dismissed window.
         * @returns {boolean} Whether a reference can receive focus.
         */
        restore() {
            if (!restore.hidden) showWindow();
            return panel.matches(":popover-open");
        },
        /** Yield to a successful map inspection and retain the originating answer for Restore AskEO.
         * @param {HTMLButtonElement} button Recommendation that opened the tool.
         * @returns {void}
         */
        minimizeForMap(button) {
            mapRecommendation = button;
            minimizeWindow(false);
        },
        /** Give the first reply more room on desktop unless the user already placed or sized AskEO. @returns {void} */
        expandForAnswer() {
            if (expandOnSend && view.innerWidth > 700) toggleSize();
        },
        close,
        /** Release geometry observers and controls at map shutdown. @returns {void} */
        destroy() {
            close();
            observer.disconnect();
            listeners.abort();
        },
    };
}

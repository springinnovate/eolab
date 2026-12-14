/** Position the non-modal Ask window without taking over a map tool. */

/** @typedef {{x:number,y:number,width:number,height:number}} AskBox Window bounds in viewport pixels. */

/**
 * Place Ask alongside the open panels where space allows. A user position takes priority.
 * @param {Document} doc Map document containing the window and its directory button.
 * @param {object} options Host elements and actions provided by the map application.
 * @param {HTMLElement} options.leftPanel Space occupied on the left.
 * @param {HTMLElement} options.dock Space occupied at the right or bottom.
 * @param {()=>void} options.onLaunch Restore the task that opened the directory.
 * @param {(open:boolean)=>void} options.onActiveChange Notify the conversation when the window opens or closes.
 * @param {()=>void} options.returnFocus Focus the nearest visible launcher on dismissal.
 * @returns {{close:()=>void,destroy:()=>void}} Close the window or release all event handlers.
 */
export function initializeAskWindow(doc, {leftPanel, dock, onLaunch, onActiveChange, returnFocus}) {
    const view = doc.defaultView;
    const panel = doc.querySelector("#ask-eolab-page");
    const launcher = doc.querySelector("#open-ask-eolab");
    const move = doc.querySelector("#ask-move");
    const minimize = doc.querySelector("#ask-minimize");
    const restore = doc.querySelector("#ask-restore");
    const listeners = new AbortController();
    const options = {signal:listeners.signal};
    const margin = 6, minWidth = 290, minHeight = 315;
    let small = false;
    /** @type {AskBox|null} Last user placement at full size. */
    let custom = null;
    /** @type {AskBox} Current visible rectangle. */
    let box;

    /** Prefer the gap below the left panel or beside it when it is tall.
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
        const width = Math.min(390, end - start - 24);
        const height = Math.min(454, bottom - top);
        return {x:Math.round((start + end - width) / 2), y:Math.round((top + bottom - height) / 2), width, height};
    }

    /** Keep the title and resize handles reachable after a move or viewport change. @returns {void} */
    function place() {
        if (!panel.matches(":popover-open")) return;
        const proposed = custom ?? initialBox();
        const right = view.innerWidth - margin;
        const bottom = view.innerHeight - margin;
        const width = Math.min(right - margin, small ? 220 : Math.max(minWidth, proposed.width));
        const height = Math.min(bottom - margin, small ? panel.querySelector("header").offsetHeight + 4 : Math.max(minHeight, proposed.height));
        const x = Math.min(right - width, Math.max(margin, proposed.x));
        const y = Math.min(bottom - height, Math.max(margin, proposed.y));
        box = {x, y, width, height};
        Object.assign(panel.style, {left:x+"px", top:y+"px", width:width+"px", height:height+"px"});
    }

    /** Switch between the draggable title and the conversation without losing the draft.
     * @param {boolean} minimized Whether only the title should be visible.
     * @returns {void}
     */
    function setMinimized(minimized) {
        small = minimized;
        panel.classList.toggle("is-minimized", small);
        minimize.hidden = small;
        restore.hidden = !small;
        place();
        (small ? restore : minimize).focus({preventScroll:true});
    }

    /** Dismiss Ask without closing another map panel or clearing its conversation. @returns {void} */
    function close() {
        if (!panel.matches(":popover-open")) return;
        const hadFocus = panel.contains(doc.activeElement);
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
            if (edges) {
                custom = resizeBox(origin, edges, dx, dy);
            } else {
                const size = small ? custom ?? initialBox() : origin;
                custom = {...size, x:origin.x + dx, y:origin.y + dy};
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
        const opened = panel.matches(":popover-open");
        if (!opened) panel.showPopover();
        launcher.setAttribute("aria-expanded", "true");
        setMinimized(false);
        const form = doc.querySelector("#ask-form");
        (opened && !form.hidden ? doc.querySelector("#ask-question") : move).focus({preventScroll:true});
        onActiveChange(true);
    }, options);
    move.addEventListener("dblclick", () => setMinimized(!small), options);
    minimize.addEventListener("click", () => setMinimized(true), options);
    restore.addEventListener("click", () => setMinimized(false), options);
    doc.querySelector("#ask-close").addEventListener("click", close, options);
    panel.addEventListener("keydown", event => {
        if (event.key === "Escape" && !event.isComposing) {
            event.stopPropagation();
            close();
        }
    }, options);
    view.addEventListener("resize", place, options);
    const observer = new view.ResizeObserver(place);
    observer.observe(leftPanel);
    observer.observe(dock);
    return {
        close,
        /** Release geometry observers and controls at map shutdown. @returns {void} */
        destroy() {
            close();
            observer.disconnect();
            listeners.abort();
        },
    };
}

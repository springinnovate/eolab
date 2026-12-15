/** Map-layer loading feedback and recovery, separate from analysis. */

/** @typedef {import('./tile-recovery.js').MapTileStatus} MapTileStatus */
/** @typedef {import('./leaflet-layer-set.js').RenderedLayer} RenderedLayer */
/** @typedef {{running:number,waiting:number}} RenderQueue All users' current render requests. */
/**
 * @typedef {Object} MapRenderStatus
 * @property {(layers:RenderedLayer[],independent:boolean)=>void} selectLayers Track visible additions until their first tile.
 * @property {(key:string,status:MapTileStatus)=>void} updateLayer Report progress from one independent grid.
 * @property {(status:MapTileStatus)=>void} update Report progress for the viewport.
 * @property {(missingTiles:number)=>void} updateOverlayFailures Report missing reference tiles independently.
 * @property {(queue:RenderQueue|null)=>void} setQueue Show the latest available counts.
 * @property {()=>void} remove Release the status surfaces and timer.
 */

const WAIT_DELAY_MS = 3000;

/**
 * Build a non-interactive wait notice in the map's uncovered area. Keep changing
 * seconds and queue counts outside the status announcement.
 * @param {HTMLElement} container Leaflet canvas.
 * @return {{overlay:HTMLElement,caption:HTMLElement,elapsed:HTMLElement,activity:HTMLElement,running:HTMLElement,waiting:HTMLElement}} Notice fields.
 */
function createWaitNotice(container) {
    const doc = container.ownerDocument;
    /** Create a styled element in the map's document.
     * @param {string} tag HTML tag.
     * @param {string} className Presentation class.
     * @return {HTMLElement} Detached element.
     */
    function element(tag, className) {
        const node = doc.createElement(tag);
        node.setAttribute("class", className);
        return node;
    }
    const overlay = element("div", "map-wait");
    overlay.hidden = true;
    const area = element("div", "map-wait-area");
    const card = element("div", "map-wait-card");
    const body = element("div", "map-wait-body");
    const heading = doc.createElement("strong");
    heading.setAttribute("role", "status");
    heading.textContent = "The GeoServer is thinking…";
    const caption = element("span", "map-wait-caption");
    const elapsed = element("span", "map-wait-elapsed");
    const details = element("div", "map-wait-details");
    details.append(caption, elapsed);
    body.append(heading, details);
    const activity = element("div", "map-wait-activity");
    activity.hidden = true;
    const scope = doc.createElement("span");
    scope.textContent = "All users";
    const running = doc.createElement("b");
    const waiting = doc.createElement("b");
    const renders = doc.createElement("span");
    const queued = doc.createElement("span");
    renders.append(running, " rendering");
    queued.append(waiting, " queued");
    activity.append(scope, renders, queued);
    card.append(body, activity);
    area.append(card);
    overlay.append(area);
    container.append(overlay);
    return {overlay, caption, elapsed, activity, running, waiting};
}

/**
 * Show corner progress and recovery actions, highlighting unusually slow additions on the map.
 * @param {Object} leaflet Leaflet namespace.
 * @param {Object} map Leaflet map.
 * @param {()=>void} retry Retry failed current tiles or plan preparation.
 * @return {MapRenderStatus} Presentation lifecycle.
 */
export function addMapRenderStatus(leaflet, map, retry) {
    const control = leaflet.control({ position: "bottomleft" });
    const doc = map.getContainer().ownerDocument;
    const notice = createWaitNotice(map.getContainer());
    /** Newly added grids still waiting for their first tile, by layer key. @type {Map<string,string>} */
    let pending = new Map();
    let independent = false;
    /** @type {MapTileStatus} */
    let viewport = {phase: "idle", total: 0, loaded: 0, failed: 0};
    let missingReferences = 0;
    let started = 0;
    let timer = null;
    const root = doc.createElement("div");
    root.className = "map-render-status";
    root.hidden = true;
    const message = doc.createElement("span");
    message.setAttribute("role", "status");
    message.setAttribute("aria-atomic", "true");
    const button = doc.createElement("button");
    button.type = "button";
    button.hidden = true;
    root.append(message, button);
    button.addEventListener("click", retry);
    leaflet.DomEvent.disableClickPropagation(root);
    leaflet.DomEvent.disableScrollPropagation(root);
    root.addEventListener("keydown", stopMapKeys);

    /** Reveal a slow addition and refresh its elapsed time without polling the server. @return {void} */
    function showWait() {
        notice.elapsed.textContent = `${Math.floor((Date.now() - started) / 1000)} s elapsed`;
        if (notice.overlay.hidden) {
            notice.overlay.hidden = false;
            root.hidden = button.hidden;
        }
        timer = setTimeout(showWait, 1000);
    }

    /** End the current batch so a pan or retry cannot restart the notice. @return {void} */
    function endWait() {
        clearTimeout(timer);
        timer = null;
        pending.clear();
        notice.overlay.hidden = true;
    }

    /** Preserve the original start time while any added grid is still pending.
     * @return {void}
     */
    function refreshWait() {
        if (!pending.size) {
            endWait();
            return;
        }
        const target = pending.size === 1 ? pending.values().next().value : `${pending.size} map layers`;
        notice.caption.textContent = `Loading ${target}`;
        if (timer === null) {
            started = Date.now();
            timer = setTimeout(showWait, WAIT_DELAY_MS);
        }
    }

    /** Keep reference failures visible across updates to the underlying map. @returns {void} */
    function renderStatus() {
        const {phase, total, loaded, failed} = viewport;
        const ready = phase === "idle" || phase === "complete";
        const canRetry = failed > 0 || phase === "error" || missingReferences > 0;
        root.hidden = !canRetry && (ready || !notice.overlay.hidden);
        root.setAttribute("data-phase", missingReferences && phase !== "error" ? "incomplete" : phase);
        if (root.hidden) {
            message.textContent = "";
            button.hidden = true;
            return;
        }
        const count = total ? ` · ${loaded} of ${total} visible tiles loaded` : "";
        const missing = failed ? ` · ${failed} missing` : "";
        const progress = ready ? "" : phase === "preparing" ? "Loading map layers…"
            : phase === "error" ? viewport.message || "Couldn’t load map layers."
            : phase === "incomplete" ? `Map layers incomplete${count}${missing}`
            : `${phase === "retrying" ? "Retrying" : "Loading"} map layers…${count}${missing}`;
        const references = missingReferences
            ? `Reference layers incomplete · ${missingReferences} ${missingReferences === 1 ? "tile" : "tiles"} missing` : "";
        const text = [progress, references].filter(Boolean).join(" · ");
        if (message.textContent !== text) message.textContent = text;
        button.hidden = !canRetry;
        button.textContent = phase === "error" ? "Retry loading layers" : "Retry missing tiles";
    }

    /** Return the already-created control DOM. @return {HTMLElement} Status control. */
    control.onAdd = () => root;
    /** Release DOM listeners when Leaflet removes the control. @return {void} */
    control.onRemove = () => {
        endWait();
        notice.overlay.remove();
        button.removeEventListener("click", retry);
        root.removeEventListener("keydown", stopMapKeys);
    };
    control.addTo(map);
    return {
        /** Keep only the new and still-waiting layers from the active display.
         * @param {RenderedLayer[]} layers Visible GeoServer layers.
         * @param {boolean} separateGrids Whether each layer reports its own tile progress.
         * @return {void}
         */
        selectLayers(layers, separateGrids) {
            independent = separateGrids;
            if (!pending.size && !layers.some(layer => layer.added)) return;
            const waiting = layers.filter(layer => layer.added || pending.has(layer.key));
            if (pending.size && !waiting.some(layer => pending.has(layer.key))) endWait();
            if (!waiting.length) return;
            pending = new Map(waiting.map(({key, label}) => [key, label]));
            refreshWait();
        },
        /** Ignore already-loaded neighbors when local overlays require separate GeoServer grids.
         * @param {string} key Layer reporting progress.
         * @param {MapTileStatus} status Visible tiles in this grid.
         * @return {void}
         */
        updateLayer(key, status) {
            if (!independent || !pending.has(key)) return;
            if (status.loaded > 0) endWait();
            else if (status.phase !== "loading" || status.failed) {
                pending.delete(key);
                refreshWait();
            }
        },
        /** Drop both counts as soon as the diagnostics sample becomes unavailable.
         * @param {RenderQueue|null} queue Latest server activity, if available.
         * @return {void}
         */
        setQueue(queue) {
            notice.activity.hidden = queue === null;
            if (queue) {
                notice.running.textContent = String(queue.running);
                notice.waiting.textContent = String(queue.waiting);
            }
        },
        /**
         * Show active tile loads or failures and dismiss the control when the viewport is ready.
         * @param {MapTileStatus} status Current viewport snapshot.
         * @return {void}
         */
        update(status) {
            const { phase, loaded, failed } = status;
            if (!independent && pending.size && (loaded || failed || !["preparing", "loading"].includes(phase))) {
                endWait();
            }
            viewport = status;
            renderStatus();
        },
        /** Show exhausted retries for visible reference layers without changing the main tile counts.
         * @param {number} missingTiles Visible reference tiles still missing after automatic retries.
         * @returns {void}
         */
        updateOverlayFailures(missingTiles) {
            if (missingReferences === missingTiles) return;
            missingReferences = missingTiles;
            renderStatus();
        },
        /** Detach the control and its listeners. @return {void} */
        remove() { control.remove(); },
    };
}

/**
 * Keep keyboard activation inside the control from also panning the map.
 * @param {KeyboardEvent} event Control keyboard event.
 * @return {void}
 */
function stopMapKeys(event) { event.stopPropagation(); }

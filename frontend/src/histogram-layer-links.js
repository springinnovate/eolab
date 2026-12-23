/** Link the foreground histogram's labels to the corresponding map copies. */

/**
 * Apply pointer and keyboard emphasis only to labels for the indicated copies.
 * The combined plot represents both axes. A pointer over one axis or one row
 * takes precedence over keyboard focus left on another control.
 *
 * @param {Map<Element, string[]>} targets Workbench elements and their displayed copy keys.
 * @param {Element|null} source Target under the pointer or with visible keyboard focus.
 * @return {void}
 */
function highlightHistogramCopies(targets, source) {
    const keys = targets.get(source) ?? [];
    for (const [element, copies] of targets) {
        element.classList.toggle("is-histogram-match", copies.some(key => keys.includes(key)));
    }
}

/**
 * Link the hidden-layer notice or plotted distributions to their map copies.
 * Observe only copy identity, axis, current state and list membership. Neither
 * chart drawing nor pointer movement should rebuild the list or change a sample.
 *
 * @param {Document} doc Workbench document.
 * @param {boolean} [placing=false] Only the notice is in view while placing a sample.
 * @param {()=>void} [revealPlot] Restore the inspector before measuring a linked plot.
 * @return {()=>void} Remove the transient presentation when leaving the results.
 */
export function showHistogramLayerLinks(doc, placing = false, revealPlot = () => {}) {
    const stack = doc.querySelector("#raster-layer-list");
    const cards = doc.querySelector("#raster-histogram-list");
    const detail = doc.querySelector("#raster-histogram");
    const axes = doc.querySelector("#raster-bivariate-axes");
    const paired = doc.querySelector("#raster-bivariate-statistics");
    const marginals = doc.querySelector("#paired-distributions");
    const panel = doc.querySelector("#map-histogram-panel");
    const header = doc.querySelector("#histogram-result-header");
    const inspected = doc.querySelector("#inspected-layer-key");
    const notice = doc.querySelector("#histogram-hidden-layer");
    const template = doc.querySelector("#histogram-marker").content.firstElementChild;
    /** @type {Map<Element, string[]>} */
    const targets = new Map();
    /** @type {Set<Element>} */
    const markers = new Set();
    /** @type {Element|null} Linked target last reached with the pointer. */
    let hovered = null;
    /** @type {Element|null} Linked target with visible keyboard focus. */
    let focused = null;
    /** @type {Element|null} Plot currently outlined by a layer button. */
    let highlighted = null;
    let pulseTimer = 0;

    /** End the current highlight on timeout, replacement or exit. @return {void} */
    function clearPulse() {
        clearTimeout(pulseTimer);
        highlighted?.removeAttribute("data-linked-pulse");
        highlighted = null;
    }

    /**
     * Locate the live distribution for a copy, including a separately expanded detail.
     * @param {string} key Map copy key, independent of the layer label.
     * @param {string} axis X or Y in a comparison, otherwise empty.
     * @return {Element|null} The plotted data, or its current message while unavailable.
     */
    function plotFor(key, axis) {
        if (!paired.hidden) {
            const graph = marginals.hidden ? paired.querySelector("#raster-bivariate-histogram") :
                marginals.querySelector("#distribution-" + axis.toLowerCase());
            return graph.getClientRects().length ? graph : paired.querySelector("#raster-bivariate-statistics-status");
        }
        const owner = detail.dataset.histogramKey === key ? detail :
            [...cards.children].find(card => card.dataset.histogramKey === key);
        return owner?.querySelector(".raster-histogram-chart:not([hidden]), .categorical-area-chart, .raster-histogram-summary-preview") ??
            owner?.querySelector(".raster-histogram-summary-status, .raster-histogram-status") ?? null;
    }

    /**
     * Reveal an obscured plot below the sticky header, scrolling only the inspector.
     * @param {Element|null} plot Current graph or status for the chosen layer.
     * @param {string} axis Axis title to emphasize on a shared plot.
     * @return {void}
     */
    function highlightPlot(plot, axis) {
        clearPulse();
        if (!plot) return;
        const bounds = plot.getBoundingClientRect();
        const top = header.getBoundingClientRect().bottom;
        const bottom = panel.getBoundingClientRect().bottom;
        if (bounds.top < top || bounds.bottom > bottom) {
            panel.scrollTop += bounds.top - top - Math.max(0, (bottom - top - bounds.height) / 2);
        }
        highlighted = plot;
        plot.setAttribute("data-linked-pulse", axis.toLowerCase() || "single");
        pulseTimer = setTimeout(clearPulse, 1100);
    }

    /**
     * Add a keyboard-accessible action beside the layer name without activating the row.
     * @param {Element} row Map layer with a corresponding histogram.
     * @param {string} key Exact map copy shown in the graph.
     * @param {string} [axis] Optional comparison position.
     * @return {void}
     */
    function markLayer(row, key, axis = "") {
        const icon = template.cloneNode(true);
        icon.querySelector("b").textContent = axis;
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "histogram-marker";
        const joint = !paired.hidden && marginals.hidden;
        button.title = joint ? `Highlight ${axis} axis` : axis ? `Highlight ${axis} histogram` : "Highlight histogram";
        button.setAttribute("aria-label", button.title + " for " + row.getAttribute("aria-label"));
        button.append(...icon.childNodes);
        button.addEventListener("click", () => {
            revealPlot();
            highlightPlot(plotFor(key, axis), axis);
        });
        row.querySelector(".map-layer-title").append(button);
        markers.add(button);
    }

    /** Add one decorative mark without replacing any label or focus target.
     * @param {Element} label Histogram name or axis label.
     * @param {string} [axis] Optional comparison position.
     * @return {void}
     */
    function mark(label, axis = "") {
        const marker = template.cloneNode(true);
        marker.querySelector("b").textContent = axis;
        label.prepend(marker);
        markers.add(marker);
    }

    /** Remove only the cues owned by the foreground histogram. @return {void} */
    function clear() {
        clearPulse();
        for (const marker of markers) marker.remove();
        markers.clear();
        for (const element of targets.keys()) {
            element.classList.remove("is-histogram-match", "is-histogram-current");
            if (element.parentElement === stack) {
                element.querySelector(".raster-layer-name")?.removeAttribute("aria-description");
            } else if (element.parentElement === cards) element.removeAttribute("aria-description");
        }
        targets.clear();
    }

    /** Find the nearest linked surface, excluding group headings inside the first row.
     * @param {EventTarget|null} node Event endpoint, possibly outside the document.
     * @return {Element|null} Linked row, distribution or axis.
     */
    function targetFor(node) {
        for (let element = node; element instanceof Element; element = element.parentElement) {
            if (element.classList.contains("map-layer-group-heading")) return null;
            if (targets.has(element)) return element;
        }
        return null;
    }

    /** Match a hidden copy without marking it as plotted, or follow the displayed distributions. @return {void} */
    function refresh() {
        clear();
        /** @type {Map<string, string|undefined>} Copy key to axis, absent for ordinary 1D results. */
        const roles = new Map();
        const hiddenKey = notice.dataset.layerKey;
        if (hiddenKey) {
            targets.set(notice, [hiddenKey]);
            targets.set(inspected, [hiddenKey]);
        } else if (placing) {
            return;
        } else if (!paired.hidden) {
            for (const picker of axes.querySelectorAll("[data-paired-axis]")) {
                const axis = picker.dataset.pairedAxis;
                const key = picker.querySelector("select").dataset.histogramKey;
                if (!key) continue;
                roles.set(key, axis);
                targets.set(picker, [key]);
                mark(picker.querySelector("label"));
                for (const part of paired.querySelectorAll("[data-paired-axis]")) {
                    if (part.dataset.pairedAxis !== axis) continue;
                    targets.set(part, [key]);
                    const title = part.querySelector("h3");
                    if (title) mark(title);
                }
            }
            targets.set(paired.querySelector(".paired-histogram-frame"), [...roles.keys()]);
        } else {
            const current = stack.querySelector(".raster-layer-row.is-current")?.dataset.layerKey;
            const visible = cards.querySelectorAll("[data-histogram-key]");
            for (const card of visible) {
                const {histogramKey: key, histogramAxis: axis} = card.dataset;
                roles.set(key, axis);
                targets.set(card, [key]);
                mark(card.querySelector(".raster-histogram-summary-name"), axis);
                const isCurrent = visible.length > 1 && current === key;
                card.classList.toggle("is-histogram-current", isCurrent);
                const description = [];
                if (isCurrent) description.push("Current layer");
                if (axis) {
                    description.push(axis === "X" ? "X · Left" : "Y · Right");
                    const select = doc.querySelector(axis === "X" ? "#distribution-left" : "#distribution-right");
                    targets.set(select.parentElement, [key]);
                }
                if (description.length) card.setAttribute("aria-description", description.join(", "));
            }
            const active = detail.dataset.histogramKey;
            if (active) {
                if (!roles.has(active)) roles.set(active, undefined);
                targets.set(detail, [active]);
            }
            if (visible.length === 1) {
                targets.set(doc.querySelector("#histogram-header-statistics"), [visible[0].dataset.histogramKey]);
            }
            if (roles.has(inspected.dataset.layerKey)) targets.set(inspected, [inspected.dataset.layerKey]);
        }
        for (const row of stack.children) {
            const key = row.dataset.layerKey;
            if (hiddenKey && key === hiddenKey) {
                targets.set(row, [key]);
                row.querySelector(".raster-layer-name")?.setAttribute("aria-description", "Hidden on the map");
                continue;
            }
            if (!roles.has(key)) continue;
            const axis = roles.get(key);
            targets.set(row, [key]);
            markLayer(row, key, axis);
            let description = "Shown in Raster histogram";
            if (axis && !paired.hidden) description = "Raster histogram · " + axis + " axis";
            else if (axis) description = axis === "X" ? "Raster histogram · X (left)" : "Raster histogram · Y (right)";
            row.querySelector(".raster-layer-name")?.setAttribute("aria-description", description);
        }
        // Redrawing a label is not a new pointer gesture. A stationary cursor
        // can still match :hover on the row the keyboard just left.
        if (!targets.has(hovered)) hovered = null;
        focused = doc.activeElement?.matches(":focus-visible") ? targetFor(doc.activeElement) : null;
        highlightHistogramCopies(targets, hovered ?? focused);
    }

    /** Follow the latest input, including the first pointer move after keyboard navigation.
     * @param {PointerEvent|FocusEvent} event Pointer boundary or focus change.
     * @return {void}
     */
    function follow(event) {
        if (event.type === "focusin" || event.type === "focusout") {
            const keyboard = event.type === "focusin" && event.target.matches(":focus-visible");
            focused = keyboard ? targetFor(event.target) : null;
            if (keyboard) {
                hovered = null;
                doc.addEventListener("pointermove", follow, {once: true});
            }
        } else {
            const next = targetFor(event.type === "pointerout" ? event.relatedTarget : event.target);
            if (hovered === next) return;
            hovered = next;
        }
        highlightHistogramCopies(targets, hovered ?? focused);
    }

    const lists = new MutationObserver(refresh);
    for (const list of [stack, cards]) lists.observe(list, {childList: true});
    const labels = new MutationObserver(refresh);
    labels.observe(stack, {subtree: true, attributeFilter: ["aria-current", "data-layer-key"]});
    labels.observe(inspected, {attributeFilter: ["data-layer-key"]});
    labels.observe(notice, {attributeFilter: ["data-layer-key"]});
    labels.observe(paired, {attributeFilter: ["hidden"]});
    labels.observe(marginals, {attributeFilter: ["hidden"]});
    for (const region of [cards, detail, axes]) {
        labels.observe(region, {subtree: true, attributeFilter: ["data-histogram-key", "data-histogram-axis"]});
    }
    const events = ["pointerover", "pointerout", "focusin", "focusout"];
    for (const type of events) doc.addEventListener(type, follow);
    refresh();
    return () => {
        lists.disconnect();
        labels.disconnect();
        doc.removeEventListener("pointermove", follow);
        for (const type of events) doc.removeEventListener(type, follow);
        clear();
    };
}

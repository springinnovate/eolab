/**
 * Map-background selector. Basemaps stay below data layers and never take part
 * in catalog selection or analysis.
 */

const OUTLINES_URL = new URL("./assets/country-outlines.geojson", import.meta.url);
const ERROR_TILE_URL = "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22/%3E";

/**
 * Browser-safe settings for one tiled map background.
 * @typedef {Object} BasemapTileSettings
 * @property {string} url Raster tile URL template containing the tile coordinates.
 * @property {string} attribution HTML credits shown on the map.
 * @property {number} [maxNativeZoom] Highest zoom with source tiles.
 */

/**
 * The detailed background and other tile backgrounds enabled for this site.
 * @typedef {BasemapTileSettings & {
 *   carto?: BasemapTileSettings,
 *   maptiler?: BasemapTileSettings,
 *   maptilerStreets?: BasemapTileSettings
 * }} BasemapConfiguration
 */

/**
 * Show the selected basemap in a native dropdown in the lower-right map corner.
 * The configured detailed map is selected initially. Country outlines are a
 * bundled display asset fetched only when selected; None removes the background.
 *
 * @param {Object} leaflet Leaflet namespace.
 * @param {Object} map Initialized Leaflet map.
 * @param {BasemapConfiguration} configuration Browser-safe tile settings.
 * @param {number[][]} bounds Canonical single-world bounds.
 * @param {typeof fetch} [fetchAsset=globalThis.fetch] Static outline asset reader.
 * @return {Object} Leaflet control with restore(id) and snapshot({preferred}) for provider IDs.
 * Removing it cancels loading and removes its background.
 */
export function addBasemapControl(leaflet, map, configuration, bounds, fetchAsset = globalThis.fetch) {
    const paneName = "eolab-basemap-pane";
    const pane = map.getPane(paneName) ?? map.createPane(paneName);
    pane.style.zIndex = "150";
    pane.style.pointerEvents = "none";

    const baseName = configuration.url?.includes("tile.opentopomap.org/") ? "OpenTopoMap" : "Default basemap";
    const tileOptions = [
        { id: "carto", label: "Light (CARTO)", tiles: configuration.carto },
        { id: "maptiler", label: "Satellite (MapTiler)", tiles: configuration.maptiler },
        { id: "detailed", label: baseName, tiles: configuration },
        { id: "maptiler-streets", label: "Street map", tiles: configuration.maptilerStreets },
    ];
    const options = [
        ...tileOptions.filter(option => option.tiles),
        { id: "outlines", label: "Country outlines" },
        { id: "none", label: "None" },
    ];

    const layers = new Map();
    let activeLayer = null;
    let pending = null;
    /** @type {{preferred:string,effective:string,option:HTMLOptionElement,warning:string}|null} */
    let fallback = null;
    let select, status;
    const control = leaflet.control({ position: "bottomright" });
    /** @type {HTMLButtonElement} Retry action for missing tiles in the current background. */
    let retry;
    /** @type {Map<HTMLImageElement, string>} Tile requests still needed after Leaflet shows its error image. */
    const failedTiles = new Map();

    /**
     * Create one single-world tile background from its configured provider.
     * @param {BasemapTileSettings} settings Provider settings.
     * @param {boolean} isMapTiler Whether to send the site origin for MapTiler's domain-restricted keys.
     * @return {Object} Detached Leaflet tile layer.
     */
    function tileBackground(settings, isMapTiler) {
        return leaflet.tileLayer(settings.url, {
            attribution: settings.attribution,
            ...(isMapTiler ? { referrerPolicy: "strict-origin" } : {}),
            pane: paneName,
            className: "eolab-basemap",
            errorTileUrl: ERROR_TILE_URL,
            maxZoom: 22,
            maxNativeZoom: settings.maxNativeZoom ?? 17,
            noWrap: true,
            bounds,
        });
    }

    /**
     * Retain a failed image's request for retry while it is still on this map.
     * @param {{tile:HTMLImageElement,coords:{x:number,y:number,z:number}}} event Leaflet tile failure.
     * @return {void}
     */
    function reportTileError({ tile, coords }) {
        failedTiles.set(tile, activeLayer.getTileUrl(coords));
        if (!retry.hidden) return;
        const id = control.snapshot();
        const name = id === "maptiler" ? "satellite" : id === "maptiler-streets" ? "street map" : "basemap";
        status.hidden = false;
        status.textContent = `Some ${name} tiles could not load.`;
        retry.hidden = false;
    }

    /** Dismiss the tile warning once no failed requests remain. @return {void} */
    function clearTileFailures() {
        failedTiles.clear();
        if (retry.hidden) return;
        if (retry.ownerDocument.activeElement === retry) select.focus();
        retry.hidden = true;
        status.textContent = "";
        status.hidden = true;
    }

    /**
     * Stop offering a retry for images that Leaflet removed during a pan or zoom.
     * @param {{tile:HTMLImageElement}} event Removed tile.
     * @return {void}
     */
    function forgetRemovedTile({ tile }) {
        if (failedTiles.delete(tile) && !failedTiles.size) clearTileFailures();
    }

    /** Replace only failed placeholders, leaving loaded tiles and map layers in place. @return {void} */
    function retryFailedTiles() {
        for (const [tile, url] of failedTiles) tile.src = url;
        clearTileFailures();
    }

    /** Detach the background and release its failed images and listeners. @return {void} */
    function removeActiveBasemap() {
        if (!activeLayer) return;
        activeLayer.off("tileerror", reportTileError);
        activeLayer.off("tileunload", forgetRemovedTile);
        activeLayer.off("tileabort", forgetRemovedTile);
        clearTileFailures();
        map.removeLayer(activeLayer);
        activeLayer = null;
    }

    /**
     * Replace only this control's background, preserving viewport and all data layers.
     * Cancel obsolete outline loads so late responses cannot restore an old choice.
     * @param {string} id Selected option identifier.
     * @return {Promise<void>} Settles after the background is attached or a load error is shown.
     */
    async function selectBasemap(id) {
        pending?.abort();
        pending = null;
        removeActiveBasemap();
        status.textContent = "";
        status.hidden = true;
        select.removeAttribute("aria-busy");
        if (id === "none") return;

        const isMapTiler = id === "maptiler" || id === "maptiler-streets";
        if (!layers.has(id)) {
            if (id === "outlines") {
                const request = new AbortController();
                pending = request;
                status.hidden = false;
                status.textContent = "Loading country outlines…";
                select.setAttribute("aria-busy", "true");
                try {
                    const response = await fetchAsset(OUTLINES_URL, { signal: request.signal });
                    if (!response.ok) throw new Error("Outline asset unavailable");
                    const geometry = await response.json();
                    if (request.signal.aborted) return;
                    layers.set(id, leaflet.geoJSON(geometry, {
                        pane: paneName,
                        interactive: false,
                        attribution: '<a href="https://www.naturalearthdata.com/">Natural Earth</a>',
                        style: { color: "#8a9199", weight: 0.8, opacity: 1, fill: false },
                    }));
                } catch {
                    if (request.signal.aborted) return;
                    showFallback("outlines", "Country outlines", "none");
                    return;
                } finally {
                    if (pending === request) {
                        pending = null;
                        select.removeAttribute("aria-busy");
                    }
                }
            } else {
                const { tiles } = tileOptions.find(option => option.id === id);
                layers.set(id, tileBackground(tiles, isMapTiler));
            }
        }
        activeLayer = layers.get(id);
        status.textContent = "";
        status.hidden = true;
        if (id !== "outlines") {
            activeLayer.on("tileerror", reportTileError);
            activeLayer.on("tileunload", forgetRemovedTile);
            activeLayer.on("tileabort", forgetRemovedTile);
        }
        activeLayer.addTo(map);
    }

    /** Show the unavailable choice separately so the user can explicitly pick the fallback.
     * @param {string} preferred Requested background to remember.
     * @param {string} label Name of the unavailable background.
     * @param {"detailed"|"none"} effective Background currently on the map.
     * @return {void}
     */
    function showFallback(preferred, label, effective) {
        const displayed = effective === "none" ? "None" : baseName;
        const option = select.ownerDocument.createElement("option");
        option.disabled = true;
        option.value = "";
        const shortLabel = {carto: "Light", maptiler: "Satellite"}[preferred] ?? label;
        option.textContent = `${shortLabel} → ${displayed}`;
        select.append(option);
        select.value = "";
        const warning = `${label} unavailable. Showing ${displayed}.` +
            (preferred === "outlines" ? " Select Country outlines to retry." : "");
        fallback = {preferred, effective, option, warning};
        status.textContent = warning;
        status.hidden = false;
    }

    /** Retire the temporary option when the user chooses a background or opens another map.
     * @return {void}
     */
    function clearFallback() {
        fallback?.option.remove();
        fallback = null;
    }

    /** Replace the saved choice with the user's explicit selection. @return {void} */
    function applySelectedBasemap() {
        clearFallback();
        void selectBasemap(select.value);
        map.fire("basemapchange");
    }

    /** Return a provider ID without including URLs or keys.
     * @param {{preferred?:boolean}} [options] Keep the requested ID for a personal workspace.
     * @return {string} Displayed ID by default, or the preferred ID across a temporary fallback.
     */
    control.snapshot = ({preferred = false} = {}) => {
        if (!fallback) return select.value;
        return preferred ? fallback.preferred : fallback.effective;
    };

    /**
     * Restore a saved background and explain a temporary fallback beside the selector.
     * @param {string} id Saved provider ID.
     * @return {Promise<string|null>} Warning for an unavailable provider, otherwise null.
     */
    control.restore = async function restore(id) {
        clearFallback();
        const available = options.some(option => option.id === id);
        select.value = available ? id : "detailed";
        const loading = selectBasemap(select.value);
        if (!available) showFallback(id, tileOptions.find(option => option.id === id)?.label ?? "Saved basemap", "detailed");
        await loading;
        return fallback?.preferred === id ? fallback.warning : null;
    };

    /**
     * Keep keyboard interaction with the dropdown from panning the map.
     * @param {KeyboardEvent} event Control key event.
     * @return {void}
     */
    function stopMapKeys(event) {
        event.stopPropagation();
    }

    /** Build the basemap selector and its loading or error message. @return {HTMLElement} Map control. */
    control.onAdd = function onAdd() {
        const doc = map.getContainer().ownerDocument;
        const root = doc.createElement("div");
        root.className = "eolab-basemap-control";
        select = doc.createElement("select");
        select.setAttribute("aria-label", "Basemap");
        for (const { id, label } of options) {
            const option = doc.createElement("option");
            option.value = id;
            option.textContent = label;
            select.append(option);
        }
        select.value = "detailed";
        status = doc.createElement("p");
        status.setAttribute("role", "status");
        status.hidden = true;
        retry = doc.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.setAttribute("aria-label", "Retry failed basemap tiles");
        retry.className = "secondary-button";
        retry.hidden = true;
        retry.addEventListener("click", retryFailedTiles);
        root.append(select, status, retry);
        leaflet.DomEvent.disableClickPropagation(root);
        leaflet.DomEvent.disableScrollPropagation(root);
        root.addEventListener("keydown", stopMapKeys);
        select.addEventListener("change", applySelectedBasemap);
        void selectBasemap("detailed");
        return root;
    };

    /** Release pending work, listeners, and the active background. @return {void} */
    control.onRemove = function onRemove() {
        clearFallback();
        pending?.abort();
        pending = null;
        select.removeEventListener("change", applySelectedBasemap);
        retry.removeEventListener("click", retryFailedTiles);
        control.getContainer().removeEventListener("keydown", stopMapKeys);
        removeActiveBasemap();
        layers.clear();
    };
    return control.addTo(map);
}

/** Track and retry visible images in one Leaflet tile grid. */

// Per-image retry schedule for grids without their own recovery policy.
// Server queue wait limits are configured separately through environment variables.
// Immediate busy responses retry at 1, 5, 15, 30, and 60 seconds.
// Time spent awaiting each HTTP response is additional to these delays.
const RETRY_DELAYS_MILLISECONDS = Object.freeze([1000, 4000, 10000, 15000, 30000]);

/**
 * @typedef {Object} MapTileStatus
 * @property {"idle"|"preparing"|"loading"|"retrying"|"complete"|"incomplete"|"error"} phase Rendering state.
 * @property {number} total Tiles intersecting the current viewport.
 * @property {number} loaded Successfully loaded visible tiles, including transparent images.
 * @property {number} failed Visible failures with no per-image retry pending.
 * @property {string} [message] Optional preparation error.
 */

/** Own tile observations and retry timers without attaching or removing layers. */
export class TileRecovery {
    /**
     * Observe a grid before its first attachment to the map.
     * @param {Object} map Leaflet map with zoom scales, pixel bounds and public events.
     * @param {Object} layer Leaflet WMS layer with public tile events and optional
     * reloadTile(image) transport for requests that cannot reload an image URL.
     * @param {(status:MapTileStatus)=>void} onStatus Current-view status observer.
     * @param {{observeOnly?:boolean}} [options] Report visible tile counts without retrying images when the grid owner handles retries.
     */
    constructor(map, layer, onStatus, {observeOnly = false} = {}) {
        this.map = map;
        this.layer = layer;
        this.onStatus = onStatus;
        this.observeOnly = observeOnly;
        this.tiles = new Map();
        /** Whether a loaded tile covers the viewport, including one Leaflet retains during a zoom. @type {boolean} */
        this.hasLoadedTilesInView = false;
        this.destroyed = false;
        this.scheduled = false;
        this.onMove = () => this.refresh();
        this.handlers = {
            tileloadstart: ({ tile, coords }) => {
                this.forget(tile);
                this.tiles.set(tile, { coords, source: tile.src, phase: "loading", attempts: 0, timer: null });
                this.refresh();
            },
            tileload: ({ tile }) => {
                const record = this.tiles.get(tile);
                if (!record) return;
                clearTimeout(record.timer);
                record.timer = null;
                record.phase = "loaded";
                this.refresh();
            },
            tileerror: ({ tile }) => this.retryTile(tile),
            tileunload: ({ tile }) => this.forget(tile),
            tileabort: ({ tile }) => this.forget(tile),
        };
        for (const [event, handler] of Object.entries(this.handlers)) layer.on(event, handler);
        map.on("moveend zoomend", this.onMove);
    }

    /** Retry exhausted visible images unless the grid owner handles retries. @return {void} */
    retryFailedTiles() {
        if (this.destroyed || this.observeOnly) return;
        for (const [tile, record] of this.tiles) {
            if (record.phase !== "failed" || !this.isVisible(record)) continue;
            record.attempts = 0;
            record.phase = "retrying";
            this.reloadTile(tile, record.source);
        }
        this.refresh();
    }

    /** Cancel timers and detach all observers, leaving the layer to its owner. @return {void} */
    destroy() {
        this.destroyed = true;
        this.hasLoadedTilesInView = false;
        for (const record of this.tiles.values()) clearTimeout(record.timer);
        this.tiles.clear();
        for (const [event, handler] of Object.entries(this.handlers)) this.layer.off(event, handler);
        this.map.off("moveend zoomend", this.onMove);
    }

    /**
     * Record a failed image and, when enabled, retry it up to five times while visible.
     * Leaving the view cancels pending timers. In observation mode the grid owner
     * decides when to retry.
     * @param {HTMLImageElement} tile Failed image.
     * @return {void}
     */
    retryTile(tile) {
        const record = this.tiles.get(tile);
        if (this.destroyed || !record || record.timer !== null) return;
        record.phase = "failed";
        if (!this.observeOnly && this.isVisible(record) && record.attempts < RETRY_DELAYS_MILLISECONDS.length) {
            record.phase = "retrying";
            record.timer = setTimeout(() => {
                record.timer = null;
                if (this.destroyed || !this.tiles.has(tile)) return;
                if (this.isVisible(record)) this.reloadTile(tile, record.source);
                else record.phase = "failed";
                this.refresh();
            }, RETRY_DELAYS_MILLISECONDS[record.attempts++]);
        }
        this.refresh();
    }

    /**
     * Repeat the layer's tile request or reload a native image URL.
     * @param {HTMLImageElement} tile Failed image.
     * @param {string} source Original source for native image transports.
     * @return {void}
     */
    reloadTile(tile, source) {
        if (typeof this.layer.reloadTile === "function") this.layer.reloadTile(tile);
        else tile.src = source;
    }

    /**
     * Forget an unloaded or aborted tile and cancel its retry.
     * @param {HTMLImageElement} tile Image discarded by Leaflet.
     * @return {void}
     */
    forget(tile) {
        clearTimeout(this.tiles.get(tile)?.timer);
        this.tiles.delete(tile);
        this.refresh();
    }

    /**
     * Test current-zoom viewport intersection, excluding the retained tile buffer.
     * @param {{coords:{x:number,y:number,z:number}}} record Tile coordinates.
     * @return {boolean} Whether the tile is currently visible.
     */
    isVisible(record) {
        const zoom = this.map.getZoom();
        return record.coords.z === Math.round(zoom) && this.#intersectsViewport(record.coords, zoom);
    }

    /** Test a tile's footprint in the viewport's pixel coordinates.
     * @param {{x:number,y:number,z:number}} coords Tile column, row and native zoom.
     * @param {number} zoom Current map zoom, including fractional steps.
     * @return {boolean} Whether the scaled tile overlaps the viewport.
     */
    #intersectsViewport({x, y, z}, zoom) {
        const bounds = this.map.getPixelBounds();
        const size = this.layer.getTileSize();
        const scale = zoom === z ? 1 : this.map.getZoomScale(zoom, z);
        const width = size.x * scale, height = size.y * scale;
        return x * width < bounds.max.x && (x + 1) * width > bounds.min.x &&
            y * height < bounds.max.y && (y + 1) * height > bounds.min.y;
    }

    /** Cancel offscreen retries and publish counts after the current event burst. @return {void} */
    refresh() {
        if (this.destroyed) return;
        for (const record of this.tiles.values()) {
            if (!this.isVisible(record) && record.timer !== null) {
                clearTimeout(record.timer);
                record.timer = null;
                record.phase = "failed";
            }
        }
        if (this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            if (this.destroyed) return;
            const records = [...this.tiles.values()];
            const tiles = records.filter(record => this.isVisible(record));
            const loaded = tiles.filter(record => record.phase === "loaded").length;
            const zoom = this.map.getZoom();
            this.hasLoadedTilesInView = loaded > 0 || records.some(({coords, phase}) => phase === "loaded" &&
                coords.z !== Math.round(zoom) && this.#intersectsViewport(coords, zoom));
            const failed = tiles.filter(record => record.phase === "failed").length;
            const retrying = tiles.some(record => record.phase === "retrying");
            const pending = tiles.length - loaded - failed;
            const phase = retrying ? "retrying" : pending ? "loading" : failed ? "incomplete" : "complete";
            this.onStatus({ phase, total: tiles.length, loaded, failed });
        });
    }
}

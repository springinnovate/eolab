/** Plan the requests for a small, tile-aligned Web Mercator map. */
const world = 2 * Math.PI * 6378137;
const limit = Math.atan(Math.sinh(Math.PI)) * 180 / Math.PI;

/** @typedef {[number,number,number,number]} Extent West, south, east, north in degrees. */
/** @typedef {{action:string,bbox:number[]}} Tile One newly exposed 256-pixel square in metres. */

/**
 * Keep a non-wrapping layer inside the part of the world that can be shown on the map.
 * @param {number[]} bounds Geographic layer bounds.
 * @returns {Extent|null} Visible extent, or null for unsupported bounds.
 */
export function visibleExtent(bounds) {
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) return null;
    const [west, south, east, north] = bounds;
    if (west < -180 || east > 180 || west > east || south > north || north < -limit || south > limit) return null;
    return [west, Math.max(south, -limit), east, Math.min(north, limit)];
}

/**
 * Find a shared place to inspect on two layers before visiting them separately.
 * @param {Extent} a First geographic extent.
 * @param {Extent} b Second geographic extent.
 * @returns {Extent|null} Common area including a shared point, or null for disjoint layers.
 */
export function overlap(a, b) {
    return visibleExtent([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
}

/** Project latitude to the fraction of the map south of its northern edge.
 * @param {number} degrees Latitude inside the Web Mercator limit.
 * @returns {number} Normalized distance from the top. */
function mercatorY(degrees) {
    return (1 - Math.asinh(Math.tan(degrees * Math.PI / 180)) / Math.PI) / 2;
}

/** Convert a vertical tile coordinate back to a latitude for the analysis API.
 * @param {number} y Fraction of the map measured from the top.
 * @returns {number} Latitude in degrees. */
function latitude(y) {
    return Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
}

/**
 * Open a 512-pixel square, pan one tile, then zoom in around the chosen point.
 * The pan keeps two tiles. Inspections use the final view and the same click.
 * @param {Extent} extent One visible layer or the intersection of both layers.
 * @returns {{tiles:Tile[],position:{longitude:number,latitude:number},
 * viewport:{crs:string,bbox:number[],width:number,height:number,x:number,y:number},
 * selectedBounds:{west:number,south:number,east:number,north:number}}} One map visit.
 */
export function mapVisit(extent) {
    const [west, south, east, north] = extent;
    const position = {
        longitude: west + (east - west) * (0.2 + Math.random() * 0.6),
        latitude: south + (north - south) * (0.2 + Math.random() * 0.6),
    };
    const x = (position.longitude + 180) / 360;
    const y = mercatorY(position.latitude);
    const span = Math.max((east - west) / 360, mercatorY(south) - mercatorY(north));
    const zoom = Math.max(2, Math.min(21, Math.floor(-Math.log2(span))));
    const size = 2 ** zoom;
    /** @type {Tile[]} */
    const tiles = [];

    /** Align a two-tile view without wrapping at the world boundary.
     * @param {number} fraction Target coordinate as a world fraction.
     * @param {number} count Number of tiles on one axis at this zoom.
     * @returns {number} First tile index. */
    function start(fraction, count) {
        return Math.max(0, Math.min(count - 2, Math.round(fraction * count) - 1));
    }

    /** Project a square of adjacent tiles to a WMS bounding box.
     * @param {number} column Left tile index.
     * @param {number} row Top tile index.
     * @param {number} count Number of tiles along the world at this zoom.
     * @param {number} edge Side length in tiles.
     * @returns {number[]} West, south, east and north in metres. */
    function bounds(column, row, count, edge) {
        return [(column / count - .5) * world, (.5 - (row + edge) / count) * world,
            ((column + edge) / count - .5) * world, (.5 - row / count) * world];
    }

    const left = start(x, size), top = start(y, size);
    const panRight = left === 0 || (left < size - 2 && x * size >= left + 1);
    const closer = size * 2;
    const column = start(x, closer), row = start(y, closer);
    for (const offset of [0, 1]) {
        for (const dx of [0, 1]) tiles.push({action: "Open", bbox: bounds(left + dx, top + offset, size, 1)});
    }
    for (const offset of [0, 1]) {
        tiles.push({action: "Pan", bbox: bounds(panRight ? left + 2 : left - 1, top + offset, size, 1)});
    }
    for (const offset of [0, 1]) {
        for (const dx of [0, 1]) tiles.push({action: "Zoom", bbox: bounds(column + dx, row + offset, closer, 1)});
    }
    return {
        tiles, position,
        viewport: {crs: "EPSG:3857", bbox: bounds(column, row, closer, 2), width: 512, height: 512,
            x: (x * closer - column) * 256, y: (y * closer - row) * 256},
        selectedBounds: {west: column / closer * 360 - 180, east: (column + 2) / closer * 360 - 180,
            south: latitude((row + 2) / closer), north: latitude(row / closer)},
    };
}

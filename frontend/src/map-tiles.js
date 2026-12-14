/** Plan non-overlapping groups of 512-pixel map blocks in the single Web Mercator world. */

const radius = 6378137;
const radians = Math.PI / 180;
const blockSide = 512;

// Bound retained Processing runs and keep even 256-entry styles inside the composite plan budget.
export const MAX_TILE_BATCHES = 12;

/** @typedef {{west:number,south:number,east:number,north:number}} Bounds */
/** @typedef {{bounds:Bounds,pixelSize:number}} MapViewport WGS84 selection and map resolution in meters. */
/** @typedef {Bounds & {pixelSize:number}} MapTileGrid Half-open block indices relative to the Web Mercator origin. */

/** Snap the map outward to whole map blocks without changing fractional zoom resolution.
 * @param {MapViewport} viewport Current clipped map.
 * @return {MapTileGrid} Stable block addresses for this zoom.
 */
export function mapTileGrid({bounds, pixelSize}) {
    const units = radius / (blockSide * pixelSize);
    // Remove projection roundoff at an exact block boundary, including at high zoom.
    const west = bounds.west * radians * units, east = bounds.east * radians * units;
    const south = Math.max(-Math.PI, Math.asinh(Math.tan(bounds.south * radians))) * units;
    const north = Math.min(Math.PI, Math.asinh(Math.tan(bounds.north * radians))) * units;
    return {west: Math.floor(west + 1e-8), east: Math.ceil(east - 1e-8),
        south: Math.floor(south + 1e-8), north: Math.ceil(north - 1e-8), pixelSize};
}

/** Convert a rectangle of adjacent blocks to one map selection.
 * @param {MapTileGrid} grid Missing blocks at a single resolution.
 * @return {MapViewport} WGS84 bounds clipped to the Web Mercator world.
 */
export function mapTileSelection(grid) {
    const step = blockSide * grid.pixelSize / radius;
    return {pixelSize: grid.pixelSize, bounds: {
        west: Math.max(-180, grid.west * step / radians),
        east: Math.min(180, grid.east * step / radians),
        south: Math.atan(Math.sinh(Math.max(-Math.PI, grid.south * step))) / radians,
        north: Math.atan(Math.sinh(Math.min(Math.PI, grid.north * step))) / radians,
    }};
}

/** Group adjacent missing blocks into horizontal runs, then join identical runs across rows.
 * @template {{grid:MapTileGrid}} T
 * @param {MapTileGrid} grid Visible block range.
 * @param {T[]} candidates Unexpired, non-overlapping batches for the requested calculation.
 * @return {{reuse:T[],missing:MapTileGrid[],compact:boolean}} Existing batches, new rectangular selections and whether to replace a fragmented cache.
 */
export function planMapTiles(grid, candidates) {
    const reuse = candidates.filter(({grid: area}) => area.pixelSize === grid.pixelSize &&
        area.west < grid.east && area.east > grid.west && area.south < grid.north && area.north > grid.south);
    if (!reuse.length) return {reuse, missing: [grid], compact: false};

    // Coverage can only change at a batch edge. Skip directly to the next edge.
    const rows = new Set([grid.south, grid.north]);
    for (const {grid: area} of reuse) {
        rows.add(Math.max(area.south, grid.south));
        rows.add(Math.min(area.north, grid.north));
    }
    const edges = [...rows].sort((a, b) => a - b);
    const missing = [];
    for (let i = 1; i < edges.length; i++) {
        const south = edges[i - 1], north = edges[i];
        const covered = reuse.map(batch => batch.grid).filter(area => area.south <= south && area.north >= north)
            .sort((a, b) => a.west - b.west);
        let west = grid.west;
        for (const area of [...covered, {west: grid.east, east: grid.east}]) {
            const east = area.west;
            if (west < east) {
                const below = missing.find(box => box.west === west && box.east === east && box.north === south);
                if (below) below.north = north;
                else missing.push({west, east, south, north, pixelSize: grid.pixelSize});
            }
            west = area.east;
        }
    }
    // A fragmented view still needs to fit in one ordinary map plan.
    if (reuse.length + missing.length > MAX_TILE_BATCHES) return {reuse: [], missing: [grid], compact: true};
    return {reuse, missing, compact: false};
}

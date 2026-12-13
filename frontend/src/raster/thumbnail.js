/** Small, styled WMS previews for the rasters in a map publication. */
import {buildCategoricalRasterStyleParameter} from "./wms.js";

/** Render the visible area, falling back to the raster extent when it is off screen.
 * @param {string} endpoint Same-origin WMS proxy.
 * @param {Object} layer Captured public rendering descriptor.
 * @param {Object} bounds Map viewport in geographic coordinates.
 * @param {Object} crs Leaflet web Mercator coordinate system.
 * @param {number[]} extent Published geographic bounds.
 * @return {string} GetMap URL with the original palette and no credentials.
 */
export function rasterThumbnailUrl(endpoint, layer, bounds, crs, extent) {
    let [west, south, east, north] = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
    if (extent && (east <= extent[0] || west >= extent[2] || north <= extent[1] || south >= extent[3])) {
        [west, south, east, north] = extent;
    }
    const sw = crs.project({lat: south, lng: west});
    const ne = crs.project({lat: north, lng: east});
    const query = new URLSearchParams({service: "WMS", request: "GetMap", version: "1.3.0", crs: "EPSG:3857",
        bbox: [sw.x, sw.y, ne.x, ne.y].join(","), width: "165", height: "111", format: "image/png",
        transparent: "true", layers: layer.layerName, styles: layer.styleName,
        ...(layer.styleDefinition ? {raster_style: buildCategoricalRasterStyleParameter(layer.styleDefinition)}
            : {env: layer.styleEnvironment})});
    return endpoint + (endpoint.includes("?") ? "&" : "?") + query;
}

/** Supply committed editor features to point, lasso and polygon-area consumers. */
import {exportAnnotationGeoJSON} from "./geojson.js";
import {filterAnnotationPolygons} from "./summary-area.js";
import {EMPTY_VECTOR_FILTER} from "../vector/filter.js";

/** Describe the matching original features in one committed drawing snapshot.
 * @param {Object} layer Committed drawing, including shared contributions and the applied filter.
 * @param {Object} allSelection Unfiltered vector input from the source list. Membership below already includes the applied filter.
 * @param {(layer:Object,filter:Object,signal:AbortSignal)=>Promise<string[]>} intersect Read original drawing IDs intersecting a lasso.
 * @return {Object} Source identity, point and lasso rows, and exact geometry for the selected original IDs.
 */
export function drawingSelectionTarget(layer, allSelection, intersect) {
    const polygons = filterAnnotationPolygons(layer.polygons, layer.filter);
    const collection = exportAnnotationGeoJSON({name: layer.label, polygons});
    const features = new Map(collection.features.map(feature => {
        const bbox = [Infinity, Infinity, -Infinity, -Infinity];
        for (const [x, y] of feature.geometry.coordinates[0]) {
            bbox[0] = Math.min(bbox[0], x); bbox[1] = Math.min(bbox[1], y);
            bbox[2] = Math.max(bbox[2], x); bbox[3] = Math.max(bbox[3], y);
        }
        return [feature.id, {...feature, bbox}];
    }));
    const featureIds = [...features.keys()];
    const selection = {...allSelection, featureIds};
    return {key: layer.key, label: layer.label, selection,
        identity: JSON.stringify([layer.filter, collection.features]),
        /** Return the original features in membership order.
         * @param {string[]} ids IDs obtained from this committed view.
         * @return {Object[]} Geographic GeoJSON features with their original bounds.
         * @throws {Error} If an original feature has left the view.
         */
        features(ids) {
            return ids.map(id => {
                const feature = features.get(id);
                if (!feature) throw new Error("The drawing changed. Select its polygons again.");
                return feature;
            });
        },
        /** Select whole committed polygons intersecting the gesture or matching the layer filter.
         * @param {Object|null} polygon Geographic lasso or null for all matching features.
         * @param {AbortSignal} signal Cancels the comparison.
         * @return {Promise<Object>} Exact rows, highlight and immutable membership.
         * @throws {Error} If the original drawing or comparison is unavailable.
         */
        async readFeatures(polygon, signal) {
            const ids = polygon ? await intersect({...layer, polygons, drawingSource: layer.drawingSource?.pending ? null : layer.drawingSource}, {...EMPTY_VECTOR_FILTER, lasso: polygon}, signal) : featureIds;
            signal.throwIfAborted();
            const rows = this.features(ids);
            return {matched: rows.length, features: rows, geometry: {type: "FeatureCollection", features: rows},
                selection: {...selection, featureIds: ids}};
        },
    };
}

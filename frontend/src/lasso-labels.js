/** Describe selected shapes consistently in the layer picker, inspector and analysis task. */

/**
 * Name common map features using the layer label and geometry, falling back to the geometry alone.
 * @param {{label:string,geometryKind?:string}} target Retained layer.
 * @return {{one:string,many:string}} Singular and plural labels for instructions and counts.
 */
export function lassoNames({label, geometryKind}) {
    if (geometryKind === "polygon") return /\bcount(?:y|ies)\b/i.test(label) ?
        {one: "county", many: "counties"} : {one: "polygon", many: "polygons"};
    if (geometryKind === "line") return /\broads?\b/i.test(label) ?
        {one: "road segment", many: "road segments"} : {one: "line", many: "lines"};
    if (geometryKind === "point") return /\bpower plants?\b/i.test(label) ?
        {one: "power plant", many: "power plants"} : {one: "point", many: "points"};
    return {one: "feature", many: "features"};
}

/**
 * Describe the entire retained set independently of the latest gesture.
 * @param {{label:string,geometryKind?:string}} target Retained layer.
 * @param {number} count Selected original features.
 * @return {string} Selection count with geometry-specific units.
 */
export function lassoCount(target, count) {
    const {one, many} = lassoNames(target);
    return `${count ? count.toLocaleString() : "No"} ${count === 1 ? one : many} selected`;
}

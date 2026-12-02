/** Choices for sampling continuous Earth Engine sources on the prepared grid. */
export const interpolationLabels = Object.freeze({
    nearest: "Nearest neighbor", bilinear: "Bilinear", bicubic: "Bicubic",
});

/** Capture custom methods for a run, coverage check or preparation request.
 * @param {Record<string,string>} [methods] Source choices that differ from defaults.
 * @return {{interpolation?:Record<string,string>}} Optional wire field, omitted for a default stack.
 */
export function interpolationInput(methods) {
    return methods && Object.keys(methods).length ? {interpolation: {...methods}} : {};
}

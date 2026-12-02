/** Choices for sampling continuous Earth Engine sources on the prepared grid. */
export const interpolationLabels = Object.freeze({
    nearest: "Nearest neighbor", bilinear: "Bilinear", bicubic: "Bicubic",
});

/** Change one source method and omit overrides that equal the scientific default.
 * @param {Record<string,string>} overrides Current choices shared across roles.
 * @param {string} alias Scientific source alias.
 * @param {string} method Newly selected interpolation method.
 * @param {string} defaultMethod Packaged default for this source.
 * @return {Record<string,string>} Independent overrides for the next check or run.
 */
export function changeInterpolation(overrides, alias, method, defaultMethod) {
    const updated = {...overrides};
    if (method === defaultMethod) delete updated[alias];
    else updated[alias] = method;
    return updated;
}

/** Capture custom methods for a run, coverage check or preparation request.
 * @param {Record<string,string>} [methods] Source choices that differ from defaults.
 * @return {{interpolation?:Record<string,string>}} Optional wire field, omitted for a default stack.
 */
export function interpolationInput(methods) {
    return methods && Object.keys(methods).length ? {interpolation: {...methods}} : {};
}

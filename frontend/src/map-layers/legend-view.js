/** Shared DOM rendering for layer-list and on-map legends. */
/** @typedef {import('./layer-stack-view.js').LayerLegend} LayerLegend */
/** @typedef {import('./layer-stack-view.js').LegendSymbol} LegendSymbol */

/** Build a compact layer key for a visibility row using the same symbols as its expanded legend.
 * @param {Document} doc Page displaying the layer controls.
 * @param {LayerLegend} legend Fixed, classified or continuous appearance.
 * @param {number} opacity Whole-layer opacity applied to its individual colors.
 * @return {SVGSVGElement|HTMLSpanElement|null} Decorative graphic, or null when no colors are defined.
 */
export function buildLegendSwatch(doc, legend, opacity) {
    if (legend.kind === "gradient") return buildLegendGradient(doc, legend, opacity);
    if (!legend.entries?.length) return legend.symbol ? buildLegendSymbol(doc, legend.symbol, opacity) : null;
    const strip = doc.createElement("span");
    strip.className = "map-layer-legend-palette";
    strip.setAttribute("aria-hidden", "true");
    for (const {symbol} of legend.entries) {
        const swatch = doc.createElement("span");
        const isLine = symbol.shape === "line";
        swatch.style.backgroundColor = isLine ? symbol.stroke : symbol.fill;
        swatch.style.opacity = String((isLine ? symbol.strokeOpacity : symbol.fillOpacity) * opacity);
        strip.append(swatch);
    }
    return strip;
}

/** Schematic geometry for the two examples displayed in a style sheet. */
const SAMPLE_POLYGONS = [
    "8,24 21,10 51,6 74,10 101,5 125,12 135,26 123,34 86,36 62,32 32,37",
    "8,21 25,8 58,5 81,12 108,7 133,18 126,30 101,36 77,31 58,36 29,32",
];
const SAMPLE_LINES = ["M 5 33 Q 22 34 37 26 T 73 20 T 108 15 L 136 8",
    "M 4 32 L 28 29 Q 49 22 72 21 T 113 14 L 138 10"];

/**
 * Draw a representative polygon, line, or point using its fill and stroke settings.
 * Large strokes and points are scaled to fit compact keys. A style-sheet sample uses their map sizes.
 * @param {Document} documentContext Owning document.
 * @param {LegendSymbol} symbol Adapter-supplied geometry appearance.
 * @param {number} opacity Effective layer opacity, from zero through one.
 * @param {number|null} [sampleIndex=null] Draw the first or second full-size schematic example.
 * @return {SVGElement} Decorative symbol with independent fill and stroke opacity.
 */
export function buildLegendSymbol(documentContext, symbol, opacity, sampleIndex = null) {
    const sample = sampleIndex !== null;
    const svg = documentContext.createElementNS("http://www.w3.org/2000/svg", "svg");
    if (sample && symbol.shape !== "point") {
        svg.setAttribute("viewBox", "0 0 142 42");
        svg.setAttribute("preserveAspectRatio", "none");
    } else if (!sample) svg.setAttribute("viewBox", "0 0 28 22");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const tag = symbol.shape === "point" ? "circle" : symbol.shape === "line" ? "path" : sample ? "polygon" : "rect";
    const shape = documentContext.createElementNS("http://www.w3.org/2000/svg", tag);
    let dimensions;
    if (tag === "circle") dimensions = sample ? {cx: "50%", cy: "50%", r: symbol.pointSize / 2}
        : {cx: 14, cy: 11, r: Math.min(symbol.pointSize / 2, 8)};
    else if (tag === "path") dimensions = {d: sample ? SAMPLE_LINES[sampleIndex] : "M 3 17 L 11 6 L 18 15 L 25 5"};
    else if (tag === "polygon") dimensions = {points: SAMPLE_POLYGONS[sampleIndex]};
    else dimensions = {x: 4, y: 4, width: 20, height: 14, rx: 1};
    for (const [name, value] of Object.entries(dimensions)) shape.setAttribute(name, String(value));
    if (sample) shape.setAttribute("vector-effect", "non-scaling-stroke");
    shape.setAttribute("fill", symbol.fill ?? "none");
    shape.setAttribute("fill-opacity", String(symbol.fillOpacity * opacity));
    shape.setAttribute("stroke", symbol.stroke);
    shape.setAttribute("stroke-opacity", String(symbol.strokeOpacity * opacity));
    shape.setAttribute("stroke-width", String(sample ? symbol.strokeWidth : Math.min(symbol.strokeWidth, 6)));
    shape.setAttribute("stroke-linecap", "round");
    shape.setAttribute("stroke-linejoin", "round");
    svg.append(shape);
    return svg;
}

/**
 * Draw the raster owner's color ramp over a transparency checkerboard.
 * @param {Document} documentContext Owning document.
 * @param {LayerLegend} legend Raster gradient and text alternative.
 * @param {number} opacity Effective layer opacity.
 * @return {HTMLSpanElement} Decorative gradient strip.
 */
export function buildLegendGradient(documentContext, legend, opacity) {
    const background = documentContext.createElement("span");
    background.className = "map-layer-legend-gradient";
    background.setAttribute("aria-hidden", "true");
    const ramp = documentContext.createElement("span");
    ramp.style.background = legend.gradient;
    ramp.style.opacity = String(opacity);
    background.append(ramp);
    return background;
}


/**
 * Draw the complete symbol key or color ramp supplied by a layer owner.
 * @param {Document} documentContext Owning document.
 * @param {LayerLegend} legend Layer-owned legend snapshot.
 * @param {number} opacity Effective whole-layer opacity.
 * @param {boolean} [compactValues=false] Shorten labels in narrow keys while keeping distinct values distinguishable.
 * @return {HTMLDivElement} All legend entries, without disclosure or styling controls.
 */
export function buildLegendContents(documentContext, legend, opacity, compactValues = false) {
    const details = documentContext.createElement("div");
    details.className = "map-layer-legend-contents";
    const field = documentContext.createElement("span");
    field.className = "map-layer-legend-field";
    field.textContent = typeof legend.label === "string" ? legend.label : "";
    details.append(field);
    if (legend.kind === "gradient") {
        const ramp = buildLegendGradient(documentContext, legend, opacity);
        ramp.title = legend.description;
        const labels = documentContext.createElement("div");
        labels.className = "map-layer-legend-values";
        const numbers = legend.labels.filter(value => typeof value === "number");
        const canRound = compactValues && new Set(numbers.map(formatLegendNumber)).size === new Set(numbers).size;
        for (const [index, value] of legend.labels.entries()) {
            const text = documentContext.createElement("span");
            if (typeof value === "string") {
                text.textContent = value;
                labels.append(text);
                continue;
            }
            const caption = documentContext.createElement("span");
            caption.className = "map-layer-legend-value-label";
            caption.textContent = (compactValues ? ["Min", "Mid", "Max"] : ["Minimum", "Midpoint", "Maximum"])[index];
            const number = documentContext.createElement("span");
            number.textContent = canRound ? formatLegendNumber(value) : String(value);
            number.title = String(value);
            text.append(caption, number);
            labels.append(text);
        }
        details.append(ramp, labels);
        if (!legend.entries?.length) return details;
    }
    const list = documentContext.createElement("ul");
    list.className = "map-layer-legend-list";
    for (const entry of (legend.entries ?? (legend.symbol ? [{ label: legend.label ?? "", symbol: legend.symbol }] : []))) {
        const item = documentContext.createElement("li");
        const swatch = documentContext.createElement("span");
        swatch.className = "map-layer-legend-swatch";
        swatch.append(buildLegendSymbol(documentContext, entry.symbol, opacity));
        swatch.setAttribute("aria-hidden", "true");
        const text = documentContext.createElement("span");
        text.textContent = entry.label;
        item.append(swatch, text);
        list.append(item);
    }
    details.append(list);
    return details;
}

/**
 * Format a raster legend value to four significant digits, using scientific notation at large or tiny magnitudes.
 * @param {number} value Raster style threshold.
 * @return {string} Short readable number; the caller retains the exact value in a tooltip.
 */
function formatLegendNumber(value) {
    const magnitude = Math.abs(value);
    return magnitude !== 0 && (magnitude < 0.001 || magnitude >= 10000)
        ? value.toExponential(3)
        : String(Number(value.toPrecision(4)));
}

/** Draw copyable sample values at their true positions on a continuous histogram. */
import { createSvgElement } from "../charts/chart-presentation.js";

/** @typedef {{measures:import("./histogram-statistics-menu.js").HistogramMeasure[],copy:(value:number,target:SVGElement)=>void}} HistogramAnnotationOptions */

/** Draw one guide per distinct value and lay out its label above the percentile guides.
 * @param {SVGSVGElement} chart Histogram SVG with the plotted bins already drawn.
 * @param {{left:number,top:number,width:number,bottom:number}} plot Bounds in SVG coordinates.
 * @param {(value:number)=>number} position Convert a visible value to a fraction of plot width.
 * @param {HistogramAnnotationOptions} annotations Selected measures and their copy action.
 * @return {{padding:number,targets:SVGElement[]}} Extra headroom and keyboard targets for focus restoration.
 */
export function drawHistogramStatisticMarkers(chart, plot, position, annotations) {
    const doc = chart.ownerDocument;
    const groups = new Map();
    for (const measure of annotations.measures) {
        if (!groups.has(measure.value)) groups.set(measure.value, []);
        groups.get(measure.value).push(measure);
    }
    const targets = [], rowEnds = [];
    const rowHeight = doc.defaultView.matchMedia?.("(pointer: coarse)").matches ? 44 : 20;
    const right = plot.left + plot.width + 3;
    for (const [value, measures] of [...groups].sort(([a], [b]) => a - b)) {
        const x = plot.left + plot.width * position(value);
        const target = createSvgElement(doc, "g", {class:"histogram-statistic-label", role:"button", tabindex:0,
            "data-statistic-label":measures.map(m => m.key).join("+"),
            "aria-label":"Copy " + measures.map(m => m.name.toLowerCase()).join(" and ") + ", " + measures[0].formatted});
        const caption = measures.length === 4 ? "Min/Mean/Median/Max" : measures.map(m => m.label).join("/");
        const name = createSvgElement(doc, "tspan", {}, caption + " ");
        const number = createSvgElement(doc, "tspan", {class:"histogram-statistic-number"}, measures[0].formatted);
        const text = createSvgElement(doc, "text", {"dominant-baseline":"central"});
        text.append(name, number);
        target.append(text);
        chart.append(target);
        const measured = text.getComputedTextLength?.() || (caption.length + measures[0].formatted.length + 1) * 7;
        const width = Math.min(right - 4, Math.ceil(measured) + 6);
        if (measured > width - 6) {
            text.setAttribute("textLength", String(width - 6));
            text.setAttribute("lengthAdjust", "spacingAndGlyphs");
        }
        const left = Math.max(3, Math.min(x - width / 2, right - width));
        let row = rowEnds.findIndex(end => end + 4 <= left);
        if (row === -1) row = rowEnds.length;
        rowEnds[row] = left + width;
        const y = plot.top - 17 - (row + 0.5) * rowHeight;
        target.setAttribute("transform", `translate(${left} ${y})`);
        target.insertBefore(createSvgElement(doc, "rect", {x:0,y:-rowHeight/2,width,height:rowHeight}), text);
        text.setAttribute("x", "3");
        target.addEventListener("click", () => annotations.copy(value, target));
        target.addEventListener("keydown", event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            annotations.copy(value, target);
        });
        const guide = createSvgElement(doc, "g", {class:"histogram-statistic-guide","aria-hidden":"true","pointer-events":"none"});
        guide.append(createSvgElement(doc, "line", {x1:x,x2:x,y1:plot.top,y2:plot.bottom,"data-statistic-value":value}),
            createSvgElement(doc, "line", {x1:x,x2:x,y1:y+rowHeight/2,y2:plot.top-10}),
            createSvgElement(doc, "circle", {cx:x,cy:plot.top-10,r:1.8}));
        chart.insertBefore(guide, targets[0] ?? target);
        targets.push(target);
    }
    return {padding:Math.max(0, rowEnds.length * rowHeight + 19 - plot.top), targets};
}

/** Present the count, map color and adjacent bins of the displayed paired histogram. */
import {formatHistogramBinRange, formatHistogramMagnitude} from "./histogram-axes.js";
import {requireRasterControl} from "./required-control.js";

/**
 * @typedef {Object} DisplayedBin
 * @property {number} xBin Horizontal index, increasing to the right.
 * @property {number} yBin Vertical index, increasing upward.
 * @property {number} xValue Horizontal value at the center.
 * @property {number} yValue Vertical value at the center.
 * @property {number} count Positive number of paired pixels.
 * @property {number} scale Fraction of the bin occupied by the square's side.
 * @property {string} color Map color at the bin center.
 * @property {string} edge Outline for a pale square, or transparent.
 * @property {string} description Both raster intervals, count and sample share.
 */

/** Paint the same relative area and color as the main plot, leaving empty bins blank.
 * @param {HTMLElement} element Swatch or nearby-bin button.
 * @param {DisplayedBin|undefined} bin Populated cell at this location, if any.
 * @return {void}
 */
function paintSwatch(element, bin) {
    element.style.setProperty("--bin-size", (bin?.scale ?? 0) * 100 + "%");
    element.style.setProperty("--bin-color", bin?.color ?? "transparent");
    element.style.setProperty("--bin-edge", bin?.edge ?? "transparent");
}

/** Show a single selected bin in the sidebar and compare its neighbors during expanded inspection. */
export class PairedBinInspector {
    /** Bind the two reference views and create stable keyboard targets for the neighborhood.
     * @param {Document} doc Document containing the paired histogram.
     * @param {(x:number,y:number)=>void} choose Select a populated bin in the main plot.
     * @throws {Error} If required inspection markup is missing.
     */
    constructor(doc, choose) {
        this.root = requireRasterControl(doc, "#paired-bin-inspector");
        this.totals = requireRasterControl(doc, "#paired-sample-count");
        this.sizeKey = requireRasterControl(doc, "#paired-size-key");
        this.swatch = requireRasterControl(doc, "#paired-swatch");
        this.pixels = requireRasterControl(doc, "#paired-pixels");
        this.share = requireRasterControl(doc, "#paired-share");
        this.width = requireRasterControl(doc, "#paired-bin-width");
        this.xInterval = requireRasterControl(doc, "#paired-x-interval");
        this.yInterval = requireRasterControl(doc, "#paired-y-interval");
        const tabs = ["key", "neighbors"].map(name => ({
            tab: requireRasterControl(doc, `#paired-${name}-tab`),
            panel: requireRasterControl(doc, `#paired-${name}`),
        }));
        /** Switch the reference without moving the selected data point.
         * @param {number} index Index of the selected tab.
         * @return {void}
         */
        const activate = index => {
            tabs.forEach(({tab, panel}, i) => {
                tab.setAttribute("aria-selected", String(i === index));
                tab.tabIndex = i === index ? 0 : -1;
                panel.hidden = i !== index;
            });
        };
        tabs.forEach(({tab}, i) => {
            tab.addEventListener("click", () => activate(i));
            tab.addEventListener("keydown", event => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - i;
                activate(next);
                tabs[next].tab.focus();
            });
        });
        this.buttons = Array.from({length: 9}, () => {
            const button = doc.createElement("button");
            button.type = "button";
            button.addEventListener("click", () => {
                choose(Number(button.dataset.x), Number(button.dataset.y));
                this.buttons.find(item => item.getAttribute("aria-current") === "true").focus({preventScroll: true});
            });
            return button;
        });
        tabs[1].panel.replaceChildren(...this.buttons);
    }

    /** Remove information about the previous sample or an empty zoom window.
     * @return {void}
     */
    clear() {
        this.root.hidden = this.totals.hidden = this.sizeKey.hidden = true;
    }

    /** Draw size examples from the same logarithmic scale used for the visible cells.
     * @param {{pairedSampleCount:number,sampledCellCount:number,approximate:boolean}} sample Full paired result.
     * @param {number} inView Pairs in the current window.
     * @param {number} maximum Largest displayed count.
     * @param {(count:number,maximum:number)=>number} scale Fractional square side for the count.
     * @return {void}
     */
    renderSample(sample, inView, maximum, scale) {
        const {pairedSampleCount, sampledCellCount} = sample;
        const excluded = sampledCellCount - pairedSampleCount;
        const visible = inView === pairedSampleCount ? "" : `${inView.toLocaleString()} of `;
        const total = pairedSampleCount.toLocaleString() + (pairedSampleCount === 1 ? " paired pixel" : " paired pixels");
        this.totals.textContent = (sample.approximate ? "Estimated · " : "") + visible + total +
            (excluded ? ` · ${excluded.toLocaleString()} excluded` : "");
        this.totals.hidden = false;
        this.root.hidden = this.sizeKey.hidden = !inView;
        if (!inView) return;
        this.sizeKey.replaceChildren("Pixels per bin");
        for (const count of new Set([1, Math.round(Math.sqrt(maximum)), maximum])) {
            const item = this.sizeKey.ownerDocument.createElement("span");
            item.style.setProperty("--bin-size", scale(count, maximum) * 100 + "%");
            item.textContent = count.toLocaleString();
            this.sizeKey.append(item);
        }
    }

    /** Keep the matrix in plot order and shift the neighborhood inward at the edges.
     * @param {DisplayedBin} bin Selected or previewed cell.
     * @param {(DisplayedBin|undefined)[][]} bins Rows of visible bins indexed by Y then X.
     * @param {{histogram:{xEdges:number[],yEdges:number[]},pairedSampleCount:number}} statistics Visible edges and full denominator.
     * @param {{xUnit?:string,yUnit?:string}} labels Units of the current rasters.
     * @return {void}
     */
    show(bin, bins, statistics, labels) {
        const {xBin, yBin, count} = bin;
        const {xEdges, yEdges} = statistics.histogram;
        paintSwatch(this.swatch, bin);
        this.pixels.textContent = count.toLocaleString() + (count === 1 ? " pixel" : " pixels");
        this.share.textContent = (count / statistics.pairedSampleCount * 100).toFixed(2) + "% of sample";
        this.xInterval.textContent = formatHistogramBinRange(xEdges[xBin], xEdges[xBin + 1], labels.xUnit);
        this.yInterval.textContent = formatHistogramBinRange(yEdges[yBin], yEdges[yBin + 1], labels.yUnit);
        const width = formatHistogramMagnitude(xEdges[xBin + 1] - xEdges[xBin], 4, labels.xUnit);
        const height = formatHistogramMagnitude(yEdges[yBin + 1] - yEdges[yBin], 4, labels.yUnit);
        this.width.textContent = `Bin width ${width} × ${height}`;
        const left = Math.max(0, Math.min(xBin - 1, xEdges.length - 4));
        const top = Math.min(bins.length - 1, Math.max(2, yBin + 1));
        this.buttons.forEach((button, i) => {
            const x = left + i % 3, y = top - Math.floor(i / 3);
            const neighbor = bins[y]?.[x];
            button.dataset.x = String(x);
            button.dataset.y = String(y);
            button.disabled = !neighbor;
            button.setAttribute("aria-current", String(neighbor === bin));
            button.setAttribute("aria-label", neighbor?.description ?? "0 pixels");
            button.textContent = (neighbor?.count ?? 0).toLocaleString();
            paintSwatch(button, neighbor);
        });
    }
}

/** Focused presentation for bivariate map controls and paired histograms. */
import { lab } from "d3";
import { createChartTooltip } from "../charts/chart-presentation.js";
import { clearRasterHistogramChart, renderRasterHistogramChart } from "./histogram-view.js";
import { createHistogramAxis } from "./histogram-axis-scale.js";
import { PairedHistogramControls } from "./paired-histogram-controls.js";
import { PairedBinInspector } from "./paired-bin-inspector.js";
import { requireRasterControl } from "./required-control.js";
import { showPalettePreviews } from "./palette-previews.js";
import {
    BIVARIATE_RASTER_PALETTES,
    getBivariateAxisCssColor,
    getBivariateColorForValues,
} from "./bivariate.js";
import {
    findRasterPairedHistogramCell,
    getHighestDensityPairedCell,
} from "./paired-statistics.js";
import { formatHistogramBinRange, formatHistogramMagnitude } from "./histogram-axes.js";
import { appendHistogramThresholdMarkers } from "./histogram-threshold-markers.js";
import { formatRasterLabelWithUnit, formatRasterValue } from "./value-format.js";
import { HistogramPercentileBar, PERCENTILE_LABELS } from "./percentile-slider-input.js";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const LEGEND_GRID_SIZE = 12;
const HISTOGRAM_VIEWBOX_WIDTH = 672;
const HISTOGRAM_MARKER_TOP_MARGIN = 12;
const HISTOGRAM_PLOT_X = 160;
const HISTOGRAM_PLOT_Y = 74;
const HISTOGRAM_PLOT_SIZE = 420;
const HISTOGRAM_MARGINAL_SIZE = 54;
// Darken only the rim of pale colors so that even a white pixel has a visible boundary.
const HISTOGRAM_EDGE_LIGHTNESS = 49;
const HISTOGRAM_PALE_LIGHTNESS = 54;
const AXIS_TITLE_MAXIMUM_LINE_LENGTH = 40;
const AXIS_TITLE_LINE_HEIGHT = 22;

/**
 * Keep the endpoint and midpoint labels distinct when the axis spans a narrow range.
 * @param {{minimum:number,maximum:number}} axis Visible raster values on one axis.
 * @return {number} Significant digits for the three ticks, keeping four for ordinary ranges.
 */
function pairedTickPrecision({minimum, maximum}) {
    const step = (maximum - minimum) / 2;
    const magnitude = Math.max(Math.abs(minimum), Math.abs(maximum));
    return Math.min(17, Math.max(4, 2 + Math.floor(Math.log10(magnitude)) - Math.floor(Math.log10(step))));
}

/**
 * Size a square so equal ratios of pixel counts give equal changes in side length.
 * One pixel always occupies 35% of the bin width, even if every count is one.
 *
 * @param {number} count Positive number of paired pixels in the bin.
 * @param {number} maximumCount Largest count in the displayed histogram.
 * @return {number} Fraction of the shorter bin dimension, from 0.35 to 0.99.
 */
function getHistogramSquareScale(count, maximumCount) {
    const fraction = count === 1 ? 0 : Math.log(count) / Math.log(maximumCount);
    return 0.35 + 0.64 * fraction;
}

/**
 * Create one SVG element with a compact attribute mapping.
 *
 * @param {Document} documentContext Owning document.
 * @param {string} name SVG element name.
 * @param {Object} [attributes={}] Stringifiable SVG attributes.
 * @return {SVGElement} Newly created SVG element.
 */
function svgElement(documentContext, name, attributes = {}) {
    const element = documentContext.createElementNS(SVG_NAMESPACE, name);
    for (const [attribute, value] of Object.entries(attributes)) {
        element.setAttribute(attribute, String(value));
    }
    return element;
}

/**
 * Show inclusive limits in the display unit of the measured axis.
 *
 * @param {number} minimum Finite lower value.
 * @param {number} maximum Finite upper value.
 * @param {string} unit Display unit of this axis's raster band.
 * @return {string} Readable interval in the source band's units.
 */
function formatRange(minimum, maximum, unit) {
    return formatRasterValue(`${minimum} to ${maximum}`, unit);
}

/**
 * Format one paired-histogram count with its share of the paired sample.
 *
 * @param {number} count Pixels represented by the cell or marginal bin.
 * @param {number} sampleCount Total valid paired pixels.
 * @param {boolean} [compact=false] Put the share in parentheses in cell descriptions.
 * @return {string} Count and share of all valid pairs at the same precision in every readout.
 */
function formatPairedSampleCount(count, sampleCount, compact = false) {
    const pixels = `${count.toLocaleString()} ${count === 1 ? "pixel" : "pixels"}`;
    const share = `${(count / sampleCount * 100).toFixed(2)}%`;
    return compact ? `${pixels} (${share})` : `${pixels} · ${share} of sample`;
}

/**
 * Build one pointer-transparent band that projects a marginal bin across the
 * paired plot.
 *
 * @param {Document} documentContext Owning DOM document.
 * @param {"x"|"y"} axis Projected histogram axis.
 * @return {SVGRectElement} Hidden guide owned by the bivariate SVG.
 */
function createBivariateProjectionGuide(documentContext, axis) {
    const guide = svgElement(documentContext, "rect", {
        "aria-hidden": "true",
        "data-projection-axis": axis,
        hidden: "",
    });
    guide.classList.add("raster-bivariate-projection-guide");
    return guide;
}

/**
 * Wrap a raster filename at readable separators without dropping characters.
 *
 * Long uninterrupted filename segments are split at the same maximum length
 * so every catalog-provided basename remains visible in the SVG.
 *
 * @param {string} label Catalog-owned raster display basename.
 * @return {string[]} Ordered, non-empty SVG title lines.
 */
function wrapAxisTitle(label) {
    const source = label.trim();
    const tokens = source.match(/[^_.\s-]+(?:[_.\s-]+|$)/g) ?? [source];
    const fragments = [];
    for (const token of tokens) {
        for (
            let start = 0;
            start < token.length;
            start += AXIS_TITLE_MAXIMUM_LINE_LENGTH
        ) {
            fragments.push(token.slice(
                start,
                start + AXIS_TITLE_MAXIMUM_LINE_LENGTH
            ));
        }
    }
    const lines = [];
    let line = "";
    for (const fragment of fragments) {
        if (
            line.length > 0 &&
            line.length + fragment.length > AXIS_TITLE_MAXIMUM_LINE_LENGTH
        ) {
            lines.push(line);
            line = fragment;
        } else {
            line += fragment;
        }
    }
    if (line.length > 0) {
        lines.push(line);
    }
    return lines.length > 0 ? lines : [source];
}

/**
 * Sample every color key once for a pair of axis ranges. The legend counts rows
 * from low to high Y, while the thumbnail's first row is at the top.
 * @param {Document} doc Document that owns the palette controls.
 * @param {import("./style.js").RasterStyle} xStyle Horizontal thresholds.
 * @param {import("./style.js").RasterStyle} yStyle Vertical thresholds.
 * @return {Map<string, {colors:string[], image:string}>} Legend fills and menu image per palette.
 */
function buildPaletteKeys(doc, xStyle, yStyle) {
    const canvas = doc.createElement("canvas");
    canvas.width = canvas.height = LEGEND_GRID_SIZE;
    const context = canvas.getContext("2d");
    const keys = new Map();
    for (const name of Object.keys(BIVARIATE_RASTER_PALETTES)) {
        const colors = [];
        for (let row = 0; row < LEGEND_GRID_SIZE; row++) {
            const y = yStyle.minimum + (row + 0.5) / LEGEND_GRID_SIZE * (yStyle.maximum - yStyle.minimum);
            for (let column = 0; column < LEGEND_GRID_SIZE; column++) {
                const x = xStyle.minimum + (column + 0.5) / LEGEND_GRID_SIZE * (xStyle.maximum - xStyle.minimum);
                const color = getBivariateColorForValues(name, xStyle, yStyle, x, y);
                colors.push(color);
                if (context) {
                    context.fillStyle = color;
                    context.fillRect(column, LEGEND_GRID_SIZE - 1 - row, 1, 1);
                }
            }
        }
        keys.set(name, {colors, image: context ? `url(${canvas.toDataURL()})` : "none"});
    }
    return keys;
}

/** Own bivariate DOM listeners and already-validated result presentation. */
export class BivariateRasterControlsView {
    /** @type {(import("./paired-bin-inspector.js").DisplayedBin|undefined)[][]} Occupied cells of the displayed matrix. */
    #bins = [];
    /** @type {{x:number,y:number,sampled:boolean}|null} Chosen values in the current sample, independent of zoom. */
    #selection = null;
    /** @type {import("./paired-bin-inspector.js").DisplayedBin|null} Visible selection behind transient previews. */
    #selectedBin = null;
    /** @type {ResizeObserver|undefined} Keep an inspected bin readable as the chart resizes. */
    #tooltipObserver;
    /** @type {(() => void)|null} Reposition only the current readout without redrawing the plot. */
    #refreshTooltip = null;
    /** @type {number[]} Thresholds used for the most recent set of palette keys. */
    #keyThresholds = [];
    /** @type {ReturnType<typeof buildPaletteKeys>} Full and miniature keys for the current axes. */
    #paletteKeys;

    /**
     * Resolve the fixed bivariate-control markup.
     *
     * @param {Document} [documentContext=globalThis.document] Owning document.
     */
    constructor(documentContext = globalThis.document) {
        this.documentContext = documentContext;
        this.placingBox = false;
        this.root = requireRasterControl(
            documentContext,
            "#raster-bivariate-controls"
        );
        this.mode = requireRasterControl(
            documentContext,
            "#raster-comparison-mode"
        );
        this.single = documentContext.querySelector("#histogram-1d");
        this.paired = documentContext.querySelector("#histogram-2d");
        this.singleResults = documentContext.querySelector("#histogram-1d-results");
        const tabs = [this.single, this.paired];
        for (const [index, tab] of tabs.entries()) {
            tab?.addEventListener("keydown", event => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next = tabs[event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index];
                if (next && !next.disabled) next.focus({preventScroll: true});
            });
        }
        this.single?.addEventListener("click", () => { if (this.mode.checked) this.mode.click(); });
        this.paired?.addEventListener("click", () => { if (!this.mode.checked) this.mode.click(); });
        this.compare = documentContext.querySelector("#compare-paired");
        this.distributions = documentContext.querySelector("#paired-distributions");
        this.compare?.addEventListener("click", () => {
            this.showMarginals = this.distributions.hidden;
            this.#presentDistributions();
        });
        this.axisPicker = requireRasterControl(documentContext, "#raster-bivariate-axes");
        this.pauseNotice = requireRasterControl(documentContext, "#raster-bivariate-paused");
        this.pauseMessage = requireRasterControl(documentContext, "#raster-bivariate-pause-message");
        this.showLayers = requireRasterControl(documentContext, "#show-bivariate-layers");
        /** Return focus to the 2D tab when showing the layers removes this action. @return {void} */
        this.resumeComparison = () => {
            this.handlers.onShowBivariateLayers();
            this.paired?.focus({preventScroll: true});
        };
        this.xRaster = requireRasterControl(documentContext, "#raster-bivariate-x");
        this.yRaster = requireRasterControl(documentContext, "#raster-bivariate-y");
        this.axisSignature = null;
        /** Send the chosen horizontal layer to the viewer. @return {void} */
        this.chooseX = () => this.handlers.onBivariateAxisChange("x", this.xRaster.value);
        /** Send the chosen vertical layer to the viewer. @return {void} */
        this.chooseY = () => this.handlers.onBivariateAxisChange("y", this.yRaster.value);
        this.status = requireRasterControl(
            documentContext,
            "#raster-bivariate-status"
        );
        this.panel = requireRasterControl(
            documentContext,
            "#raster-bivariate-panel"
        );
        this.pairLabel = requireRasterControl(documentContext, "#paired-style-label");
        this.sheetPalette = requireRasterControl(documentContext, "#paired-style-palette");
        this.palette = requireRasterControl(
            documentContext,
            "#raster-bivariate-palette"
        );
        this.swapButton = requireRasterControl(
            documentContext,
            "#swap-raster-bivariate-axes"
        );
        this.legend = requireRasterControl(
            documentContext,
            "#raster-bivariate-legend"
        );
        this.legendXRange = requireRasterControl(
            documentContext,
            "#raster-bivariate-legend-x-range"
        );
        this.legendYRange = requireRasterControl(
            documentContext,
            "#raster-bivariate-legend-y-range"
        );
        this.statisticsPanel = requireRasterControl(
            documentContext,
            "#raster-bivariate-statistics"
        );
        this.statisticsHeading = requireRasterControl(
            documentContext,
            "#raster-bivariate-statistics-heading"
        );
        this.statisticsStatus = requireRasterControl(
            documentContext,
            "#raster-bivariate-statistics-status"
        );
        this.statisticsXLabel = requireRasterControl(
            documentContext,
            "#raster-bivariate-statistics-x-label"
        );
        this.statisticsYLabel = requireRasterControl(
            documentContext,
            "#raster-bivariate-statistics-y-label"
        );
        this.retryButton = requireRasterControl(
            documentContext,
            "#retry-raster-paired-statistics"
        );
        this.histogram = requireRasterControl(
            documentContext,
            "#raster-bivariate-histogram"
        );
        this.axes = null;
        this.zoom = null;
        this.zoomHosts = {
            sliders: requireRasterControl(documentContext, "#raster-bivariate-sliders"),
            toolbar: requireRasterControl(documentContext, "#raster-bivariate-zoom"),
            limits: requireRasterControl(documentContext, "#raster-bivariate-limits"),
        };
        const {style} = this.zoomHosts.sliders;
        style.setProperty("--plot-start", (100 * HISTOGRAM_PLOT_X / HISTOGRAM_VIEWBOX_WIDTH) + "cqw");
        style.setProperty("--plot-size", (100 * HISTOGRAM_PLOT_SIZE / HISTOGRAM_VIEWBOX_WIDTH) + "cqw");
        style.setProperty("--plot-bottom", (100 * (HISTOGRAM_PLOT_Y + HISTOGRAM_MARKER_TOP_MARGIN +
            HISTOGRAM_PLOT_SIZE) / HISTOGRAM_VIEWBOX_WIDTH) + "cqw");
        this.histogramSummary = requireRasterControl(
            documentContext,
            "#raster-bivariate-histogram-summary"
        );
        this.handlers = null;
        this.styleRanges = requireRasterControl(
            documentContext, "#raster-bivariate-style-ranges"
        );
        this.rangePreviews = { x: null, y: null };
        this.thresholdMarkers = null;
        this.statisticsIsCurrent = false;
        this.rangeControls = Object.fromEntries(["x", "y"].map(axis => {
            const bar = new HistogramPercentileBar(documentContext, axis);
            requireRasterControl(documentContext, `#bivariate-${axis}-percentiles`).replaceChildren(bar.root);
            return [axis, {
                bar,
                label: requireRasterControl(documentContext, `#bivariate-${axis}-range-label`),
                status: requireRasterControl(documentContext, `#bivariate-${axis}-range-status`),
                rescale: requireRasterControl(documentContext, `#match-bivariate-${axis}-percentiles`),
                /** Report edits only for this axis. @return {void} */
                onInput: () => this.handlers?.onBivariatePercentileInput(axis),
            }];
        }));
        this.cells = new Map();
        this.activeCell = null;
        this.inspector = new PairedBinInspector(documentContext, (x, y) => this.#chooseBin(this.#bins[y][x]));
        this.legendMarker = svgElement(documentContext, "rect", {
            class: "paired-key-marker", width: 8, height: 8, "aria-hidden": "true", hidden: "",
        });
        this.keyX = requireRasterControl(documentContext, "#paired-key-x");
        this.keyY = requireRasterControl(documentContext, "#paired-key-y");
        this.statistics = null;
        this.labels = null;
        this.boundModeChange = this.#handleModeChange.bind(this);
        this.boundPaletteChange = this.#handlePaletteChange.bind(this);
        this.boundSwap = this.#handleSwap.bind(this);
        this.boundRetry = this.#handleRetry.bind(this);
    }

    /** Populate the eight shared palette definitions exactly once. @return {void} */
    populatePalettes() {
        if (this.palette.children.length > 0) {
            return;
        }
        for (const [name, definition] of Object.entries(
            BIVARIATE_RASTER_PALETTES
        )) {
            const option = this.documentContext.createElement("option");
            option.value = name;
            option.textContent = definition.label;
            this.sheetPalette.append(option.cloneNode(true));
            this.palette.append(option);
        }
    }

    /**
     * Attach bivariate controls and keep the visible tooltip aligned on resize.
     *
     * @param {Object} handlers Viewer-owned mode and request actions.
     * @param {()=>void} handlers.onShowBivariateLayers Show hidden axis layers and resume the pair.
     * @return {void}
     */
    bind(handlers) {
        this.handlers = handlers;
        const Observer = this.documentContext.defaultView?.ResizeObserver;
        if (Observer) {
            this.#tooltipObserver ??= new Observer(() => this.#refreshTooltip?.());
            this.#tooltipObserver.observe(this.histogram);
        }
        this.mode.addEventListener("change", this.boundModeChange);
        this.showLayers.addEventListener("click", this.resumeComparison);
        this.xRaster.addEventListener("change", this.chooseX);
        this.yRaster.addEventListener("change", this.chooseY);
        this.palette.addEventListener("change", this.boundPaletteChange);
        this.sheetPalette.addEventListener("change", this.boundPaletteChange);
        this.swapButton.addEventListener("click", this.boundSwap);
        this.retryButton.addEventListener("click", this.boundRetry);
        for (const controls of Object.values(this.rangeControls)) {
            controls.bar.bind(controls.onInput);
            controls.rescale.addEventListener("change", controls.onInput);
        }
    }

    /** Stop watching chart size and remove the handlers installed by {@link bind}. @return {void} */
    unbind() {
        this.#tooltipObserver?.disconnect();
        this.#refreshTooltip = null;
        this.#clearZoom();
        this.mode.removeEventListener("change", this.boundModeChange);
        this.showLayers.removeEventListener("click", this.resumeComparison);
        this.xRaster.removeEventListener("change", this.chooseX);
        this.yRaster.removeEventListener("change", this.chooseY);
        this.palette.removeEventListener("change", this.boundPaletteChange);
        this.sheetPalette.removeEventListener("change", this.boundPaletteChange);
        this.swapButton.removeEventListener("click", this.boundSwap);
        this.retryButton.removeEventListener("click", this.boundRetry);
        for (const controls of Object.values(this.rangeControls)) {
            controls.bar.unbind();
            controls.rescale.removeEventListener("change", controls.onInput);
        }
        this.handlers = null;
    }

    /**
     * Read one axis's draft percentiles and opt-in color matching choice.
     * @param {"x"|"y"} axis Paired axis.
     * @return {import("./percentile-controls-view.js").HistogramPercentileSettings} Slider percentages and matching choice.
     */
    readPercentiles(axis) {
        const controls = this.rangeControls[axis];
        return { ...controls.bar.read(), rescale: controls.rescale.checked };
    }

    /**
     * Present estimates and availability supplied by the raster coordinator.
     * @param {"x"|"y"} axis Paired axis.
     * @param {{settings:import("./percentile-controls-view.js").HistogramPercentileSettings,values:{lower:string,middle:string,upper:string}|null,range:{minimum:number,midpoint:number,maximum:number}|null,message:string,applicable:boolean,invalid:boolean,available:boolean}} state
     * Retained choices, formatted estimates, candidate thresholds and current sample availability.
     * Only applicable ranges may appear as draft markers.
     * @return {void}
     */
    renderPercentiles(axis, state) {
        const controls = this.rangeControls[axis];
        const percentiles = state.settings;
        controls.bar.render(percentiles, state.values, state.available, state.invalid);
        controls.status.textContent = state.message;
        controls.rescale.checked = percentiles.rescale;
        controls.rescale.disabled = !percentiles.rescale && !state.applicable;
        this.rangePreviews[axis] = state.applicable ? state.range ?? null : null;
        this.#renderThresholdMarkers();
    }

    /** Select the requested histogram tab without switching modes on keyboard focus.
     * @return {void}
     */
    #showAxes() {
        const paired = this.mode.checked;
        this.axisPicker.hidden = !paired;
        if (this.singleResults) this.singleResults.hidden = paired;
        if (this.single) {
            this.single.setAttribute("aria-selected", String(!paired));
            this.single.tabIndex = paired ? -1 : 0;
        }
        if (this.paired) {
            this.paired.setAttribute("aria-selected", String(paired));
            this.paired.tabIndex = paired ? 0 : -1;
            this.paired.disabled = this.mode.disabled;
        }
    }

    /**
     * Keep both axis choices available while a hidden copy pauses the chart.
     *
     * @param {{key:string,label:string,unit:string,categorical:boolean,hidden?:boolean}[]} choices
     * Visible rasters in map order followed by any hidden copies still assigned to an axis.
     * @param {string[]} keys Selected layer keys in X/Y order, empty without a valid pair.
     * @param {string} guidance Explanation of eligibility or the active comparison.
     * @return {void}
     */
    setAvailability(choices, keys, guidance) {
        const canEnter = keys.length === 2;
        this.root.hidden = false;
        this.mode.disabled = !canEnter;
        if (!canEnter) this.mode.checked = false;
        this.#showAxes();
        this.root.title = guidance;
        if (this.status.textContent !== guidance) this.status.textContent = guidance;
        this.status.classList.toggle("visually-hidden", canEnter || choices.length < 2);
        // Keep a native menu open during unrelated map updates.
        const signature = JSON.stringify([choices, keys]);
        if (signature === this.axisSignature) return;
        this.axisSignature = signature;
        const hidden = choices.filter(layer => layer.hidden);
        this.pauseNotice.hidden = !hidden.length;
        if (hidden.length) {
            this.statisticsPanel.hidden = true;
            this.pauseMessage.textContent = guidance;
            this.showLayers.textContent = hidden.length === 2 ? "Show both layers" : "Show layer";
        }
        if (canEnter) {
            const [x, y] = keys.map(key => choices.find(layer => layer.key === key).label);
            this.swapButton.setAttribute("aria-label", `Swap X/Y, X axis ${x} with Y axis ${y}`);
        }
        for (const [index, menu] of [this.xRaster, this.yRaster].entries()) {
            const otherAxis = index === 0 ? "Y" : "X";
            menu.replaceChildren(...choices.map(layer => {
                const option = this.documentContext.createElement("option");
                const inUse = layer.key === keys[1 - index];
                option.value = layer.key;
                option.disabled = layer.categorical || inUse;
                option.textContent = (layer.hidden ? "Hidden · " : "") + formatRasterLabelWithUnit(layer.label, layer.unit) +
                    (layer.categorical ? " (categorical)" : inUse ? " · " + otherAxis + " axis" : "");
                return option;
            }));
            menu.value = keys[index] ?? "";
            // A native menu can change before the viewer accepts the new pair.
            if (canEnter) menu.dataset.histogramKey = keys[index];
            else delete menu.dataset.histogramKey;
        }
    }

    /** Stage a comparison while the user is choosing the first sampling square.
     * @param {boolean} placingBox Whether the histogram placement page is open.
     * @return {void}
     */
    setBoxPlacement(placingBox) {
        if (placingBox === this.placingBox) return;
        this.placingBox = placingBox;
        this.mode.checked = !this.panel.hidden;
        this.#showAxes();
    }

    /** @return {boolean} Whether the user chose a paired histogram for the square about to be placed. */
    get compareNextBox() {
        return this.placingBox && this.mode.checked && !this.mode.disabled && !this.root.hidden;
    }

    /**
     * Render mode state, a compact titled identity, and the coordinated legend.
     *
     * @param {Object} state Viewer-owned mode presentation state.
     * @return {void}
     */
    renderMode(state) {
        if (!this.placingBox || !this.panel.hidden || state.active) this.mode.checked = state.active;
        this.#showAxes();
        this.panel.hidden = !state.active;
        this.statisticsPanel.hidden = !state.active;
        if (!state.active) {
            this.clearStatistics();
            return;
        }
        this.palette.value = this.sheetPalette.value = state.paletteName;
        this.pairLabel.textContent = `${state.xLabel} × ${state.yLabel}`;
        this.statisticsHeading.textContent =
            `${state.xLabel} vs. ${state.yLabel}`;
        this.statisticsHeading.title = this.statisticsHeading.textContent;
        this.statisticsXLabel.textContent = state.xLabel;
        this.statisticsYLabel.textContent = state.yLabel;
        this.rangeControls.x.label.textContent = formatRasterLabelWithUnit(state.xLabel, state.xUnit);
        this.rangeControls.y.label.textContent = formatRasterLabelWithUnit(state.yLabel, state.yUnit);
        this.#renderLegend(state);
    }

    /** Show map-color actions alongside the always-available percentile estimates and histogram key.
     * @param {boolean} enabled Whether to allow changes to the paired display.
     * @return {void}
     */
    setStyleEditingEnabled(enabled) {
        this.styleRanges.dataset.styleEditing = String(enabled);
    }

    /**
     * Show paired loading state without discarding the last valid chart.
     *
     * @param {string} message Current paired request guidance.
     * @return {void}
     */
    setStatisticsLoading(message) {
        this.#clearZoom();
        this.statisticsIsCurrent = false;
        this.#presentDistributions();
        this.rangePreviews = { x: null, y: null };
        this.#renderThresholdMarkers();
        this.statisticsStatus.textContent = message;
        this.retryButton.hidden = true;
        this.histogram.setAttribute("aria-busy", "true");
    }

    /**
     * Present a current paired failure and optional retry action.
     *
     * @param {Error} error Current paired request failure.
     * @param {boolean} canRetry Whether repeating may change the outcome.
     * @return {void}
     */
    renderStatisticsError(error, canRetry) {
        this.#clearZoom();
        this.statisticsIsCurrent = false;
        this.#presentDistributions();
        this.rangePreviews = { x: null, y: null };
        this.#renderThresholdMarkers();
        this.statisticsStatus.textContent = error.message;
        this.retryButton.hidden = !canRetry;
        this.histogram.removeAttribute("aria-busy");
    }

    /**
     * Render a color-faithful 2D histogram and X/Y marginals.
     *
     * @param {Object} statistics Validated paired response.
     * @param {Object} presentation Axis labels, styles, and palette identity.
     * @return {void}
     */
    renderStatistics(statistics, presentation) {
        this.statisticsIsCurrent = true;
        this.labels = presentation;
        if (this.zoom?.sample !== statistics) {
            this.#clearZoom();
            this.zoom = new PairedHistogramControls(
                this.documentContext, this.zoomHosts, statistics, presentation,
                (limits, signal) => this.handlers.onLoadPairedHistogramWindow(statistics, limits, signal),
                histogram => this.#displayHistogram(statistics, histogram)
            );
            this.#displayHistogram(statistics, statistics.histogram);
        } else {
            this.#drawStatistics();
        }
    }

    /** Discard the old sample's sliders and any scheduled or in-flight recount.
     * @return {void}
     */
    #clearZoom() {
        this.zoom?.dispose();
        this.zoom = null;
        this.#selection = null;
    }

    /** Fit the axes to the visible bins and keep percentages relative to the full sample.
     * @param {Object} sample Full authorized paired sample.
     * @param {Object} histogram Complete matrix and marginals within the displayed ranges.
     * @return {void}
     */
    #displayHistogram(sample, histogram) {
        this.statistics = {...sample, histogram};
        this.inView = histogram.xMarginalCounts.reduce((sum, count) => sum + count, 0);
        this.axes = {};
        for (const axis of ["x", "y"]) {
            const distribution = {
                edges: histogram[axis + "Edges"],
                counts: histogram[axis + "MarginalCounts"],
                total: sample.pairedSampleCount,
            };
            this.axes[axis] = createHistogramAxis(distribution);
            this.axes[axis + "Frequency"] = createHistogramAxis({
                ...distribution, frequency: true,
                counts: this.inView ? distribution.counts : sample.histogram[axis + "MarginalCounts"],
            });
        }
        this.#drawStatistics();
    }

    /**
     * Draw the visible paired bins at their map colors with square size showing pixel count.
     * Draw each interval on a light grid and outline pale colors in their own hue.
     * Refresh the marginal histograms, axes and inspection targets together.
     * @return {void}
     */
    #drawStatistics() {
        const focusedThresholdId = this.#focusedThresholdId();
        const restoreFocus = this.activeCell && this.activeCell === this.documentContext.activeElement;
        const statistics = this.statistics, presentation = this.labels;
        const { x: xAxis, y: yAxis, xFrequency, yFrequency } = this.axes;
        this.cells.clear();
        this.activeCell = null;
        const { histogram } = statistics;
        const maximumCount = Math.max(...histogram.counts.flat());
        this.#bins = histogram.counts.map(() => []);
        this.#selectedBin = null;
        this.inspector.renderSample(statistics, this.inView, maximumCount, getHistogramSquareScale);
        const xIntervals = histogram.xMarginalCounts.map((_, i) => xAxis.interval(histogram.xEdges[i], histogram.xEdges[i + 1]));
        const yIntervals = histogram.yMarginalCounts.map((_, i) => yAxis.interval(histogram.yEdges[i], histogram.yEdges[i + 1]));
        const highest = getHighestDensityPairedCell(statistics);
        const highestDescription = this.#cellDescription(
            highest.xBin,
            highest.yBin,
            highest.count
        );
        const provenance = statistics.approximate
            ? "Estimated"
            : "Exact on the X raster grid";
        const summary =
            `${presentation.xLabel}, horizontal range ${formatRange(
                statistics.xMinimum,
                statistics.xMaximum, presentation.xUnit
            )}. ${presentation.yLabel}, vertical range ${formatRange(
                statistics.yMinimum,
                statistics.yMaximum, presentation.yUnit
            )}. ${statistics.pairedSampleCount.toLocaleString()} paired ` +
            `pixels. ${provenance}; the vertical raster uses nearest-neighbor ` +
            "alignment. " +
            "Larger squares represent more pixels. Each square uses the map color at the center of its bin. " +
            (this.inView ? `Densest bin: ${highestDescription}. ` : "No paired pixels in these ranges. ") +
            `Displayed X: ${formatRange(xAxis.minimum, xAxis.maximum, presentation.xUnit)} (${xAxis.scale}); ` +
            `Y: ${formatRange(yAxis.minimum, yAxis.maximum, presentation.yUnit)} (${yAxis.scale}).`;
        const xAxisTitleLines = wrapAxisTitle(formatRasterLabelWithUnit(presentation.xLabel, presentation.xUnit) + (xAxis.scale === "log" ? " · log" : ""));
        const yAxisTitleLines = wrapAxisTitle(formatRasterLabelWithUnit(presentation.yLabel, presentation.yUnit) + (yAxis.scale === "log" ? " · log" : ""));
        const xAxisTitleY = HISTOGRAM_PLOT_Y + HISTOGRAM_PLOT_SIZE + 58;
        const viewBoxHeight = xAxisTitleY + (xAxisTitleLines.length - 1) * AXIS_TITLE_LINE_HEIGHT + 24;
        this.histogram.setAttribute(
            "viewBox",
            `0 -${HISTOGRAM_MARKER_TOP_MARGIN} ${HISTOGRAM_VIEWBOX_WIDTH} ${viewBoxHeight + HISTOGRAM_MARKER_TOP_MARGIN}`
        );
        const plotRight = HISTOGRAM_PLOT_X + HISTOGRAM_PLOT_SIZE;
        const plotBottom = HISTOGRAM_PLOT_Y + HISTOGRAM_PLOT_SIZE;
        const children = [
            svgElement(this.documentContext, "rect", {
                x: HISTOGRAM_PLOT_X,
                y: HISTOGRAM_PLOT_Y,
                width: HISTOGRAM_PLOT_SIZE,
                height: HISTOGRAM_PLOT_SIZE,
                class: "raster-bivariate-plot",
            }),
        ];
        const edges = [];
        for (const interval of xIntervals.slice(1)) {
            if (interval) edges.push(`M${HISTOGRAM_PLOT_X + interval[0] * HISTOGRAM_PLOT_SIZE} ${HISTOGRAM_PLOT_Y}V${plotBottom}`);
        }
        for (const interval of yIntervals.slice(1)) {
            if (interval) edges.push(`M${HISTOGRAM_PLOT_X} ${plotBottom - interval[0] * HISTOGRAM_PLOT_SIZE}H${plotRight}`);
        }
        children.push(svgElement(this.documentContext, "path", {
            class: "raster-bivariate-grid", d: edges.join(""), "aria-hidden": "true",
        }));
        const projectionGuides = {
            x: createBivariateProjectionGuide(this.documentContext, "x"),
            y: createBivariateProjectionGuide(this.documentContext, "y"),
        };
        children.push(projectionGuides.x, projectionGuides.y);
        const marginalBars = { x: [], y: [] };
        this.#refreshTooltip = null;
        let activeHover = null;
        /** Clear every transient plot band and projected marginal. @return {void} */
        const clearProjection = () => {
            projectionGuides.x.setAttribute("hidden", "");
            projectionGuides.y.setAttribute("hidden", "");
            for (const bar of [...marginalBars.x, ...marginalBars.y].filter(Boolean)) {
                bar.classList.remove("is-projected");
            }
        };
        /**
         * Project selected X and Y bins through the plot and into marginals.
         *
         * @param {{xBin?:number,yBin?:number}} projection Active bin indices.
         * @return {void}
         */
        const showProjection = ({ xBin, yBin }) => {
            clearProjection();
            if (xBin !== undefined) {
                projectionGuides.x.setAttribute(
                    "x",
                    String(HISTOGRAM_PLOT_X + xIntervals[xBin][0] * HISTOGRAM_PLOT_SIZE)
                );
                projectionGuides.x.setAttribute("y", String(HISTOGRAM_PLOT_Y));
                projectionGuides.x.setAttribute("width", String((xIntervals[xBin][1] - xIntervals[xBin][0]) * HISTOGRAM_PLOT_SIZE));
                projectionGuides.x.setAttribute(
                    "height",
                    String(HISTOGRAM_PLOT_SIZE)
                );
                projectionGuides.x.removeAttribute("hidden");
                marginalBars.x[xBin]?.classList.add("is-projected");
            }
            if (yBin !== undefined) {
                projectionGuides.y.setAttribute("x", String(HISTOGRAM_PLOT_X));
                projectionGuides.y.setAttribute(
                    "y",
                    String(
                        HISTOGRAM_PLOT_Y +
                        (1 - yIntervals[yBin][1]) * HISTOGRAM_PLOT_SIZE
                    )
                );
                projectionGuides.y.setAttribute(
                    "width",
                    String(HISTOGRAM_PLOT_SIZE)
                );
                projectionGuides.y.setAttribute("height", String((yIntervals[yBin][1] - yIntervals[yBin][0]) * HISTOGRAM_PLOT_SIZE));
                projectionGuides.y.removeAttribute("hidden");
                marginalBars.y[yBin]?.classList.add("is-projected");
            }
        };
        /**
         * Emphasize one datum and show its transient in-chart readout.
         *
         * @param {SVGRectElement} target Hovered cell or marginal bar.
         * @param {string[]|null} lines Marginal tooltip rows. Bins use the persistent readout.
         * @param {{xBin?:number,yBin?:number}} projection Projected bins.
         * @return {void}
         */
        const showHover = (target, lines, projection) => {
            activeHover?.classList.remove("is-hovered");
            activeHover = target;
            target.classList.add("is-hovered");
            showProjection(projection);
            if (!lines) {
                this.#refreshTooltip = null;
                tooltip.hide();
                return;
            }
            const bounds = target.getBBox();
            const text = lines.join("\n");
            this.#refreshTooltip = () => tooltip.show(text, bounds);
            this.#refreshTooltip();
        };
        /**
         * Clear hover feedback only when the departing datum still owns it.
         *
         * @param {SVGElement} target Departing cell or marginal bar.
         * @return {void}
         */
        const hideHover = (target) => {
            if (activeHover !== target) return;
            target.classList.remove("is-hovered");
            activeHover = null;
            clearProjection();
            this.#refreshTooltip = null;
            tooltip.hide();
            if (this.#selectedBin) this.#showBin(this.#selectedBin);
        };
        histogram.counts.forEach((row, yBin) => {
            row.forEach((count, xBin) => {
                const xInterval = xIntervals[xBin], yInterval = yIntervals[yBin];
                if (count === 0 || xInterval === null || yInterval === null) return;
                const width = (xInterval[1] - xInterval[0]) * HISTOGRAM_PLOT_SIZE;
                const height = (yInterval[1] - yInterval[0]) * HISTOGRAM_PLOT_SIZE;
                const left = HISTOGRAM_PLOT_X + xInterval[0] * HISTOGRAM_PLOT_SIZE;
                const top = HISTOGRAM_PLOT_Y + (1 - yInterval[1]) * HISTOGRAM_PLOT_SIZE;
                const scale = getHistogramSquareScale(count, maximumCount);
                const side = Math.min(width, height) * scale;
                const xValue = (
                    histogram.xEdges[xBin] + histogram.xEdges[xBin + 1]
                ) / 2;
                const yValue = (
                    histogram.yEdges[yBin] + histogram.yEdges[yBin + 1]
                ) / 2;
                const square = svgElement(this.documentContext, "rect", {
                    x: left + (width - side) / 2,
                    y: top + (height - side) / 2,
                    width: side,
                    height: side,
                    "aria-hidden": "true",
                });
                const color = getBivariateColorForValues(
                    presentation.paletteName,
                    presentation.xStyle,
                    presentation.yStyle,
                    xValue,
                    yValue
                );
                square.style.fill = color;
                const fill = lab(color);
                const edge = fill.l < HISTOGRAM_PALE_LIGHTNESS ? "transparent" : fill.copy({l: HISTOGRAM_EDGE_LIGHTNESS}).formatHex();
                if (edge !== "transparent") {
                    square.classList.add("raster-bivariate-outlined-square");
                    square.style.stroke = edge;
                }

                // Use the whole interval as the target even when the square represents one pixel.
                const cell = svgElement(this.documentContext, "rect", {
                    x: left, y: top, width, height, tabindex: -1, role: "button",
                });
                cell.classList.add("raster-bivariate-cell");
                const description = this.#cellDescription(xBin, yBin, count);
                const bin = {xBin, yBin, xValue, yValue, count, scale, color, edge, description};
                this.#bins[yBin][xBin] = bin;
                cell.setAttribute("aria-label", description);
                cell.addEventListener("pointerenter", () => {
                    this.#showBin(bin);
                    showHover(cell, null, bin);
                });
                cell.addEventListener("pointerleave", () => hideHover(cell));
                cell.addEventListener("focus", () => {
                    this.#showBin(bin);
                    this.histogramSummary.textContent = this.#compactCellDescription(xBin, yBin, count);
                    showHover(cell, null, bin);
                });
                cell.addEventListener("blur", () => hideHover(cell));
                cell.addEventListener("click", () => this.#chooseBin(bin));
                cell.addEventListener("keydown", event => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        this.#chooseBin(bin);
                        return;
                    }
                    const direction = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1]}[event.key];
                    if (!direction) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const [dx, dy] = direction;
                    let x = xBin + dx, y = yBin + dy;
                    while (x >= 0 && x < xIntervals.length && y >= 0 && y < yIntervals.length) {
                        const next = this.#bins[y][x];
                        if (next) {
                            this.#chooseBin(next);
                            this.activeCell.focus({preventScroll: true});
                            break;
                        }
                        x += dx;
                        y += dy;
                    }
                });
                this.cells.set(`${xBin}:${yBin}`, cell);
                children.push(square, cell);
            });
        });
        histogram.xMarginalCounts.forEach((count, xBin) => {
            const interval = xIntervals[xBin];
            if (interval === null) return;
            const percent = count / statistics.pairedSampleCount * 100;
            const height = Math.max(0, Math.min(1, xFrequency.position(percent))) * HISTOGRAM_MARGINAL_SIZE;
            const binWidth = (interval[1] - interval[0]) * HISTOGRAM_PLOT_SIZE;
            const bar = svgElement(this.documentContext, "rect", {
                x: HISTOGRAM_PLOT_X + interval[0] * HISTOGRAM_PLOT_SIZE,
                y: HISTOGRAM_PLOT_Y - height,
                width: binWidth - Math.min(1, binWidth * 0.1),
                height,
                "data-marginal-axis": "x",
            });
            bar.classList.add("raster-bivariate-marginal");
            if (percent > xFrequency.maximum || percent < xFrequency.minimum ||
                histogram.xEdges[xBin] < xAxis.minimum || histogram.xEdges[xBin + 1] > xAxis.maximum) {
                bar.classList.add("histogram-axis-clipped");
            }
            const midpoint = (
                histogram.xEdges[xBin] + histogram.xEdges[xBin + 1]
            ) / 2;
            bar.style.fill = getBivariateAxisCssColor(
                presentation.xStyle,
                midpoint
            );
            bar.setAttribute(
                "aria-label",
                `${presentation.xLabel} ${formatRange(
                    histogram.xEdges[xBin],
                    histogram.xEdges[xBin + 1], this.labels.xUnit
                )}; ${formatPairedSampleCount(
                    count,
                    statistics.pairedSampleCount
                )}.`
            );
            const tooltipLines = [
                `X: ${formatHistogramBinRange(
                    histogram.xEdges[xBin],
                    histogram.xEdges[xBin + 1], this.labels.xUnit
                )}`,
                formatPairedSampleCount(
                    count,
                    statistics.pairedSampleCount
                ),
            ];
            bar.addEventListener(
                "pointerenter",
                () => showHover(bar, tooltipLines, { xBin })
            );
            bar.addEventListener("pointerleave", () => hideHover(bar));
            marginalBars.x[xBin] = bar;
            children.push(bar);
        });
        histogram.yMarginalCounts.forEach((count, yBin) => {
            const interval = yIntervals[yBin];
            if (interval === null) return;
            const percent = count / statistics.pairedSampleCount * 100;
            const width = Math.max(0, Math.min(1, yFrequency.position(percent))) * HISTOGRAM_MARGINAL_SIZE;
            const binHeight = (interval[1] - interval[0]) * HISTOGRAM_PLOT_SIZE;
            const bar = svgElement(this.documentContext, "rect", {
                x: HISTOGRAM_PLOT_X + HISTOGRAM_PLOT_SIZE,
                y: HISTOGRAM_PLOT_Y + (1 - interval[1]) * HISTOGRAM_PLOT_SIZE,
                width,
                height: binHeight - Math.min(1, binHeight * 0.1),
                "data-marginal-axis": "y",
            });
            bar.classList.add("raster-bivariate-marginal");
            if (percent > yFrequency.maximum || percent < yFrequency.minimum ||
                histogram.yEdges[yBin] < yAxis.minimum || histogram.yEdges[yBin + 1] > yAxis.maximum) {
                bar.classList.add("histogram-axis-clipped");
            }
            const midpoint = (
                histogram.yEdges[yBin] + histogram.yEdges[yBin + 1]
            ) / 2;
            bar.style.fill = getBivariateAxisCssColor(
                presentation.yStyle,
                midpoint
            );
            bar.setAttribute(
                "aria-label",
                `${presentation.yLabel} ${formatRange(
                    histogram.yEdges[yBin],
                    histogram.yEdges[yBin + 1], this.labels.yUnit
                )}; ${formatPairedSampleCount(
                    count,
                    statistics.pairedSampleCount
                )}.`
            );
            const tooltipLines = [
                `Y: ${formatHistogramBinRange(
                    histogram.yEdges[yBin],
                    histogram.yEdges[yBin + 1], this.labels.yUnit
                )}`,
                formatPairedSampleCount(
                    count,
                    statistics.pairedSampleCount
                ),
            ];
            bar.addEventListener(
                "pointerenter",
                () => showHover(bar, tooltipLines, { yBin })
            );
            bar.addEventListener("pointerleave", () => hideHover(bar));
            marginalBars.y[yBin] = bar;
            children.push(bar);
        });

        children.push(
            svgElement(this.documentContext, "line", {
                x1: HISTOGRAM_PLOT_X,
                y1: plotBottom,
                x2: plotRight,
                y2: plotBottom,
                class: "raster-bivariate-axis",
            }),
            svgElement(this.documentContext, "line", {
                x1: HISTOGRAM_PLOT_X,
                y1: HISTOGRAM_PLOT_Y,
                x2: HISTOGRAM_PLOT_X,
                y2: plotBottom,
                class: "raster-bivariate-axis",
            })
        );
        const axisLabels = [];
        const xPrecision = pairedTickPrecision(xAxis);
        const yPrecision = pairedTickPrecision(yAxis);
        for (const [fraction, value, anchor] of [
            [0, xAxis.valueAt(0), "start"],
            [0.5, xAxis.valueAt(0.5), "middle"],
            [1, xAxis.valueAt(1), "end"],
        ]) {
            const x = HISTOGRAM_PLOT_X + HISTOGRAM_PLOT_SIZE * fraction;
            children.push(svgElement(this.documentContext, "line", {
                x1: x,
                y1: plotBottom,
                x2: x,
                y2: plotBottom + 7,
                class: "raster-bivariate-axis",
            }));
            axisLabels.push([
                formatHistogramMagnitude(value, xPrecision),
                x,
                plotBottom + 25,
                anchor,
            ]);
        }
        for (const [fraction, value] of [
            [0, yAxis.valueAt(0)],
            [0.5, yAxis.valueAt(0.5)],
            [1, yAxis.valueAt(1)],
        ]) {
            const y = plotBottom - HISTOGRAM_PLOT_SIZE * fraction;
            children.push(svgElement(this.documentContext, "line", {
                x1: HISTOGRAM_PLOT_X - 7,
                y1: y,
                x2: HISTOGRAM_PLOT_X,
                y2: y,
                class: "raster-bivariate-axis",
            }));
            axisLabels.push([
                formatHistogramMagnitude(value, yPrecision),
                HISTOGRAM_PLOT_X - 12,
                y + 5,
                "end",
            ]);
        }
        for (const [text, x, y, anchor] of axisLabels) {
            const label = svgElement(this.documentContext, "text", {
                x,
                y,
                "text-anchor": anchor,
                class: "raster-bivariate-axis-label",
            });
            label.textContent = text;
            children.push(label);
        }
        xAxisTitleLines.forEach((line, index) => {
            const xAxisLabel = svgElement(this.documentContext, "text", {
                x: HISTOGRAM_PLOT_X + HISTOGRAM_PLOT_SIZE / 2,
                y: xAxisTitleY + index * AXIS_TITLE_LINE_HEIGHT,
                "text-anchor": "middle",
                class: "raster-bivariate-axis-title",
                "data-axis": "x",
            });
            xAxisLabel.textContent = line;
            children.push(xAxisLabel);
        });
        const yAxisTitleStartX = Math.max(
            14,
            48 - (yAxisTitleLines.length - 1) * AXIS_TITLE_LINE_HEIGHT / 2
        );
        yAxisTitleLines.forEach((line, index) => {
            const x = yAxisTitleStartX + index * AXIS_TITLE_LINE_HEIGHT;
            const y = HISTOGRAM_PLOT_Y + HISTOGRAM_PLOT_SIZE / 2;
            const yAxisLabel = svgElement(this.documentContext, "text", {
                x,
                y,
                "text-anchor": "middle",
                class: "raster-bivariate-axis-title",
                "data-axis": "y",
                transform: `rotate(-90 ${x} ${y})`,
            });
            yAxisLabel.textContent = line;
            children.push(yAxisLabel);
        });
        this.thresholdMarkers = svgElement(this.documentContext, "g", {
            class: "raster-bivariate-thresholds",
        });
        this.binMarker = svgElement(this.documentContext, "rect", {
            class: "paired-bin-marker", "aria-hidden": "true", hidden: "",
        });
        this.histogram.replaceChildren(...children, this.binMarker, this.thresholdMarkers);
        const tooltip = createChartTooltip(this.documentContext, this.histogram);
        this.#renderThresholdMarkers(focusedThresholdId);
        this.#presentDistributions();
        this.histogram.setAttribute("aria-label", summary);
        this.histogram.removeAttribute("aria-busy");
        this.histogram.removeAttribute("hidden");
        this.histogramSummary.classList.toggle("visually-hidden", Boolean(this.inView));
        this.histogramSummary.textContent = this.inView ? "" :
            "No paired pixels in these ranges. Expand a range or reset both axes.";
        this.legendMarker.setAttribute("hidden", "");
        if (this.inView) {
            const hit = this.#selection && findRasterPairedHistogramCell(statistics, this.#selection.x, this.#selection.y);
            const selected = hit && this.#bins[hit.yBin][hit.xBin];
            this.#selectBin(selected ?? this.#bins[highest.yBin][highest.xBin], Boolean(selected && this.#selection.sampled));
        }
        if (restoreFocus) (this.activeCell ?? this.histogram).focus({preventScroll: true});
        this.statisticsStatus.textContent = "";
        this.retryButton.hidden = true;
    }

    /**
     * Draw committed or draft L/M/H stops on the two marginal histograms.
     * Replaces only the marker group so slider previews preserve the plot's
     * hover, keyboard focus, and sampled-cell state. Drafts are shown only
     * while the disclosure is open and the paired sample is current.
     *
     * @param {string|null} [focusedId] Focused marker before an enclosing chart redraw.
     * @return {void}
     */
    #renderThresholdMarkers(focusedId = this.#focusedThresholdId()) {
        if (this.thresholdMarkers === null) return;
        this.thresholdMarkers.replaceChildren();
        if (!this.statisticsIsCurrent || this.statistics === null) {
            if (focusedId !== null) this.histogram.focus({preventScroll: true});
            return;
        }
        let focusTarget = null;
        const plotRight = HISTOGRAM_PLOT_X + HISTOGRAM_PLOT_SIZE;
        const plotBottom = HISTOGRAM_PLOT_Y + HISTOGRAM_PLOT_SIZE;
        for (const axis of ["x", "y"]) {
            const style = this.labels[`${axis}Style`];
            const preview = this.rangePreviews[axis];
            const range = preview ?? style;
            const displayAxis = this.axes[axis];
            const group = svgElement(this.documentContext, "g", {
                "data-threshold-axis": axis,
                "data-threshold-mode": preview === null ? "committed" : "preview",
            });
            const markers = [["minimum", "lower"], ["midpoint", "middle"], ["maximum", "upper"]]
                .flatMap(([name, stop]) => {
                    const description = PERCENTILE_LABELS[stop];
                    const value = range[name];
                    const rawFraction = displayAxis.position(value);
                    if (!Number.isFinite(rawFraction)) return [];
                    const fraction = Math.max(0, Math.min(1, rawFraction));
                    const position = axis === "x"
                        ? HISTOGRAM_PLOT_X + fraction * HISTOGRAM_PLOT_SIZE
                        : HISTOGRAM_PLOT_Y + (1 - fraction) * HISTOGRAM_PLOT_SIZE;
                    return [{
                        id: name, label: description[0], position, value, color: style[`${name}Color`],
                        description: `${description} threshold for ${this.labels[`${axis}Label`]} (${axis.toUpperCase()}) at ${formatRasterValue(value, this.labels[`${axis}Unit`])}`,
                    }];
                });
            const targets = appendHistogramThresholdMarkers(this.documentContext, group, markers, {
                axis, glyphSize: 24,
                ...(axis === "x"
                    ? {edge: HISTOGRAM_PLOT_Y - HISTOGRAM_MARGINAL_SIZE, guideEnd: HISTOGRAM_PLOT_Y,
                        minimum: HISTOGRAM_PLOT_X, maximum: plotRight}
                    : {edge: plotRight + HISTOGRAM_MARGINAL_SIZE, guideEnd: plotRight,
                        minimum: HISTOGRAM_PLOT_Y, maximum: plotBottom}),
            });
            focusTarget ??= targets.find(marker => marker.getAttribute("data-threshold-id") === focusedId);
            this.thresholdMarkers.append(group);
        }
        if (focusedId !== null) (focusTarget ?? this.histogram).focus({preventScroll: true});
    }

    /** Identify the focused marker without disturbing cell or slider focus.
     * @return {string|null} Axis and threshold name, or null.
     */
    #focusedThresholdId() {
        const focused = this.documentContext.activeElement;
        return focused && this.thresholdMarkers?.contains(focused) ? focused.getAttribute("data-threshold-id") : null;
    }

    /**
     * Mark the histogram cell containing a dual point-sample result.
     *
     * @param {number} xValue Current X pixel value.
     * @param {number} yValue Current Y pixel value.
     * @return {void}
     */
    highlightPair(xValue, yValue) {
        if (this.statistics === null) return;
        const bin = findRasterPairedHistogramCell(
            this.statistics,
            xValue,
            yValue
        );
        if (bin === null) return;
        const hit = this.#bins[bin.yBin][bin.xBin];
        if (!hit) return;
        this.#selection = {x: xValue, y: yValue, sampled: true};
        this.#selectBin(hit, true);
        this.histogramSummary.textContent = "Selected bin · " + this.#compactCellDescription(hit.xBin, hit.yBin, hit.count);
    }
    /** Clear paired result content while preserving explicit mode controls. @return {void} */
    clearStatistics() {
        this.#clearZoom();
        this.statistics = null;
        this.#bins = [];
        this.#selectedBin = null;
        this.inspector.clear();
        this.legendMarker.setAttribute("hidden", "");
        this.statisticsIsCurrent = false;
        this.#presentDistributions();
        this.rangePreviews = { x: null, y: null };
        this.thresholdMarkers = null;
        this.labels = null;
        this.cells.clear();
        this.activeCell = null;
        this.#refreshTooltip = null;
        this.histogram.replaceChildren();
        this.histogram.setAttribute("hidden", "");
        this.histogram.removeAttribute("aria-busy");
        this.histogramSummary.textContent = "";
        this.statisticsStatus.textContent = "";
        this.retryButton.hidden = true;
    }

    /** Draw the two marginals using the same window, denominator and styles as the paired plot.
     * @return {void}
     */
    #presentDistributions() {
        if (!this.compare) return;
        this.compare.hidden = !this.statisticsIsCurrent || !this.inView;
        if (this.compare.hidden) this.showMarginals = false;
        this.distributions.hidden = !this.showMarginals;
        this.compare.dataset.comparing = String(Boolean(this.showMarginals));
        this.compare.textContent = this.showMarginals ? "Back to 2D histogram" : "Compare side by side";
        for (const axis of ["x", "y"]) {
            const chart = this.documentContext.querySelector("#distribution-" + axis);
            clearRasterHistogramChart(chart);
            if (this.distributions.hidden) continue;
            const sample = this.statistics;
            this.documentContext.querySelector("#distribution-" + axis + "-title").textContent =
                axis.toUpperCase() + " · " + this.labels[axis + "Label"];
            renderRasterHistogramChart(chart, {
                histogram: {
                    counts: sample.histogram[axis + "MarginalCounts"],
                    edges: sample.histogram[axis + "Edges"],
                },
                validSampleCount: sample.pairedSampleCount, estimated: sample.approximate,
                sampleMinimum: sample[axis + "Minimum"], sampleMaximum: sample[axis + "Maximum"],
            }, this.labels[axis + "Style"], this.documentContext, this.labels[axis + "Unit"], [],
            {x: this.axes[axis], y: this.axes[axis + "Frequency"]});
        }
    }

    /**
     * Show the same colors in the full key and both palette menus.
     *
     * @param {Object} state Current palette, labels, and coordinated styles.
     * @return {void}
     */
    #renderLegend(state) {
        const thresholds = [state.xStyle, state.yStyle].flatMap(
            style => [style.minimum, style.midpoint, style.maximum]
        );
        if (thresholds.some((value, index) => value !== this.#keyThresholds[index])) {
            this.#paletteKeys = buildPaletteKeys(this.documentContext, state.xStyle, state.yStyle);
            this.#keyThresholds = thresholds;
        }
        for (const select of [this.palette, this.sheetPalette]) {
            showPalettePreviews(select, name => this.#paletteKeys.get(name).image);
        }
        const {colors} = this.#paletteKeys.get(state.paletteName);
        const children = [];
        const cellSize = 100 / LEGEND_GRID_SIZE;
        for (let yIndex = 0; yIndex < LEGEND_GRID_SIZE; yIndex += 1) {
            for (let xIndex = 0; xIndex < LEGEND_GRID_SIZE; xIndex += 1) {
                const cell = svgElement(this.documentContext, "rect", {
                    x: xIndex * cellSize,
                    y: (LEGEND_GRID_SIZE - 1 - yIndex) * cellSize,
                    width: cellSize + 0.1,
                    height: cellSize + 0.1,
                });
                cell.style.fill = colors[yIndex * LEGEND_GRID_SIZE + xIndex];
                children.push(cell);
            }
        }
        const description =
            `X axis ` +
            `${state.xLabel}, range ${formatRange(
                state.xStyle.minimum,
                state.xStyle.maximum, state.xUnit
            )}. Y axis ${state.yLabel}, range ${formatRange(
                state.yStyle.minimum,
                state.yStyle.maximum, state.yUnit
            )}. Different ` +
            "value pairs can share a color.";
        const title = svgElement(this.documentContext, "title");
        title.textContent = description;
        this.legend.replaceChildren(title, ...children, this.legendMarker);
        this.legend.setAttribute("aria-label", description);
        for (const [axis, direction, caption, expanded] of [
            ["x", "X →", this.legendXRange, this.keyX], ["y", "Y ↑", this.legendYRange, this.keyY],
        ]) {
            const style = state[axis + "Style"];
            const precision = Math.max(5, pairedTickPrecision(style));
            const low = formatHistogramMagnitude(style.minimum, precision);
            const high = formatHistogramMagnitude(style.maximum, precision, state[axis + "Unit"]);
            caption.textContent = expanded.textContent = `${direction} ${state[axis + "Label"]} ${low}–${high}`;
        }
    }
    /**
     * Build one cell's axis ranges, count, and sample percentage.
     *
     * @param {number} xBin Zero-based X histogram bin.
     * @param {number} yBin Zero-based Y histogram bin.
     * @param {number} count Paired samples in the cell.
     * @return {string} Accessible paired-cell description.
     */
    #cellDescription(xBin, yBin, count) {
        const histogram = this.statistics.histogram;
        return `${this.labels.xLabel} ${formatRange(
            histogram.xEdges[xBin],
            histogram.xEdges[xBin + 1], this.labels.xUnit
        )}; ${this.labels.yLabel} ${formatRange(
            histogram.yEdges[yBin],
            histogram.yEdges[yBin + 1], this.labels.yUnit
        )}; ${formatPairedSampleCount(count, this.statistics.pairedSampleCount, true)}.`;
    }

    /**
     * Build the compact visible filename readout for one populated cell.
     *
     * @param {number} xBin Zero-based horizontal-raster histogram bin.
     * @param {number} yBin Zero-based vertical-raster histogram bin.
     * @param {number} count Paired pixels in the cell.
     * @return {string} Direct filename ranges, count, and percentage.
     */
    #compactCellDescription(xBin, yBin, count) {
        const histogram = this.statistics.histogram;
        return `X ${formatHistogramBinRange(
            histogram.xEdges[xBin],
            histogram.xEdges[xBin + 1], this.labels.xUnit
        )} · Y ${formatHistogramBinRange(
            histogram.yEdges[yBin],
            histogram.yEdges[yBin + 1], this.labels.yUnit
        )} · ` +
            formatPairedSampleCount(count, this.statistics.pairedSampleCount, true);
    }

    /** Keep a user-selected value pair through recoloring and zooming within this sample.
     * @param {import("./paired-bin-inspector.js").DisplayedBin} bin Occupied bin the user activated.
     * @return {void}
     */
    #chooseBin(bin) {
        this.#selection = {x: bin.xValue, y: bin.yValue, sampled: false};
        this.#selectBin(bin, false);
        this.histogramSummary.textContent = this.#compactCellDescription(bin.xBin, bin.yBin, bin.count);
    }

    /** Maintain a single keyboard entry point for the plot and restore it after a preview.
     * @param {import("./paired-bin-inspector.js").DisplayedBin} bin Occupied bin in the displayed window.
     * @param {boolean} sampled Whether a map point picked this bin.
     * @return {void}
     */
    #selectBin(bin, sampled) {
        this.#selectedBin = bin;
        this.activeCell?.classList.remove("is-selected", "is-sampled");
        this.activeCell?.setAttribute("tabindex", "-1");
        this.activeCell = this.cells.get(`${bin.xBin}:${bin.yBin}`);
        this.activeCell.setAttribute("tabindex", "0");
        this.activeCell.classList.add("is-selected");
        this.activeCell.classList.toggle("is-sampled", sampled);
        this.#showBin(bin);
    }

    /** Link the plot marker and color key to a preview or selection using the map's style ranges.
     * @param {import("./paired-bin-inspector.js").DisplayedBin} bin Occupied cell to inspect.
     * @return {void}
     */
    #showBin(bin) {
        const cell = this.cells.get(`${bin.xBin}:${bin.yBin}`);
        for (const name of ["x", "y", "width", "height"]) {
            this.binMarker.setAttribute(name, cell.getAttribute(name));
        }
        this.binMarker.removeAttribute("hidden");
        for (const axis of ["x", "y"]) {
            const {minimum, maximum} = this.labels[axis + "Style"];
            const fraction = (bin[axis + "Value"] - minimum) / (maximum - minimum);
            const position = 100 * (axis === "x" ? fraction : 1 - fraction);
            this.legendMarker.setAttribute(axis, String(Math.max(1, Math.min(91, position - 4))));
        }
        this.legendMarker.removeAttribute("hidden");
        this.inspector.show(bin, this.#bins, this.statistics, this.labels);
    }
    /** Apply the comparison choice to the open result, or leave it staged until placement. @return {void} */
    #handleModeChange() {
        this.#showAxes();
        if (this.placingBox && this.panel.hidden) return;
        this.handlers?.onBivariateModeChange(this.mode.checked ? "bivariate" : "overlay");
    }

    /** Forward a palette selection from the histogram or the left style sheet.
     * @param {Event} event Change from the visible palette selector.
     * @return {void}
     */
    #handlePaletteChange(event) {
        this.handlers?.onBivariatePaletteChange(event.currentTarget.value);
    }

    /** Restore the visible ranges only if the swapped reference grid is still current.
     * @return {Promise<void>} Resolves after the fresh pair is available or superseded.
     */
    async #handleSwap() {
        const previous = this.zoom;
        const sample = await this.handlers?.onBivariateSwapAxes();
        if (previous && sample && this.zoom?.sample === sample) this.zoom.restoreSwappedRanges(previous);
    }

    /** Forward paired-statistics retry. @return {void} */
    #handleRetry() {
        this.handlers?.onRetryPairedStatistics();
    }
}

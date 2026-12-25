/**
 * DOM presentation adapter for raster histograms.
 *
 * This adapter owns the histogram region, status, chart, retry and
 * result visibility, and its direct listeners. The neutral SVG
 * construction functions remain in histogram-view.js; this class only
 * supplies their owned chart element and presents coordinator-provided state.
 */
import {
    clearRasterHistogramChart,
    renderRasterHistogramChart,
} from "./histogram-view.js";
import { createCategoricalRasterHistogram } from "./categorical-histogram-view.js";
import { ContinuousHistogramControls } from "./continuous-histogram-controls.js";
import { histogramOverviewEdges } from "./histogram-bins.js";
import { HistogramStatisticsMenu } from "./histogram-statistics-menu.js";
import { HistogramSpatialPattern } from "./histogram-spatial-pattern.js";
import { RasterPercentileControlsView } from "./percentile-controls-view.js";
import { requireRasterControl } from "./required-control.js";

/**
 * @typedef {Object} RasterHistogramHandlers
 * @property {() => void} onRetryStatistics Retries raster statistics.
 * @property {import("./histogram-spatial-pattern.js").LoadPattern} onLoadHistogramPattern Locate cells of the displayed distribution.
 * @property {(statistics:Object,range:number[],signal:AbortSignal)=>Promise<import("./continuous-histogram-controls.js").HistogramBins>} onLoadHistogramRange Recount the same source and area within numeric limits.
 * @property {(key: string) => void} onSelectHistogram Activates one retained
 * raster whose histogram summary was selected.
 * @property {(key:string)=>void} [onRetryHistogram] Retry this raster's histogram.
 * @property {(key:string,settings:import("./percentile-controls-view.js").HistogramPercentileSettings)=>void}
 * onHistogramPercentiles Update this view's percentile inspection and rescale choice.
 * @property {(key:string,choice:import("./percentile-controls-view.js").HistogramFilterChoice)=>void} onHistogramFilter Choose values to include in this layer's distribution.
 */

/**
 * @typedef {Object} RasterHistogramSummary
 * @property {string} key Opaque retained-layer identity.
 * @property {string} [sourceKey] Original raster or observation represented by this layer.
 * @property {string} label Readable raster basename.
 * @property {"idle"|"loading"|"ready"|"error"} state Statistics lifecycle.
 * @property {number[]|null} counts Histogram bin counts when ready.
 * @property {string} [errorMessage] Reason the current sample is unavailable.
 * @property {string} [unavailableMessage] Presentation-only explanation replacing
 * the continuous chart, axes, and bin preview without changing statistics state.
 * @property {string} [valueUnit] Display unit of the sampled raster band.
 * @property {import("./categorical-presentation.js").CategoricalAreaPresentation|null} [categorical] Prepared category rows.
 * @property {boolean} [automatic] Show the full chart within this card.
 * @property {Object|null} [statistics] Validated statistics for the full chart.
 * @property {import("./percentile-controls-view.js").HistogramFilterPresentation|null} [filter] Current inclusion rule and pixel counts.
 * @property {Object} [style] Committed continuous raster style.
 * @property {boolean} [canRetry] Offer retry after a recoverable failure.
 * @property {import("./percentile-controls-view.js").HistogramPercentileSettings} [percentileSettings] Continuous histogram inspection settings.
 * @property {boolean} canRescale Whether this result may set this view's colors.
 * @property {string} percentileMessage Reason rescaling is unavailable, or empty text.
 */

/**
 * @typedef {Object} HistogramSummaryCard
 * @property {string} key Raster identity.
 * @property {string} signature Serialized presentation last rendered in the card.
 * @property {HTMLElement} root Article owning the chart and actions.
 * @property {HTMLButtonElement|null} button Optional detailed-histogram selection button.
 * @property {SVGSVGElement|null} chart Continuous chart with a resize observer.
 * @property {HistogramSpatialPattern|null} pattern Optional inspection for a continuous single chart.
 * @property {Object|null} statistics Current distribution shown on the chart.
 * @property {HTMLDivElement|null} toolbar Bar scale and bin width for this distribution.
 * @property {ContinuousHistogramControls|null} axisControls Continuous chart’s bar-height scale and zoom range.
 * @property {HistogramStatisticsMenu|null} statisticsMenu Sample measures and their chart annotation choices.
 * @property {string} label Layer name in the comparison menus.
 * @property {RasterPercentileControlsView|null} percentileControls Continuous histogram's percentile controls.
 * @property {import("./style.js").RasterStyle|undefined} style Current continuous colors and thresholds.
 * @property {(()=>void)|null} redraw Redraw the chart without replacing its controls.
 * @property {Array<{button:HTMLButtonElement,handleClick:()=>void}>} listeners Owned action listeners.
 */

/** Own direct DOM interaction and presentation for raster histograms. */
export class RasterHistogramControlsView {
    /**
     * Resolve the required histogram elements once at startup.
     *
     * @param {Document} [documentContext=globalThis.document] Document that
     * owns the controls and creates histogram SVG nodes.
     * @throws {Error} If any required histogram element is missing.
     */
    constructor(documentContext = globalThis.document) {
        this.documentContext = documentContext;
        this.histogram = requireRasterControl(
            documentContext,
            "#raster-histogram"
        );
        this.histogramStatus = requireRasterControl(
            documentContext,
            "#raster-histogram-status"
        );
        this.histogramChart = requireRasterControl(
            documentContext,
            "#raster-histogram-chart"
        );
        this.detailFilterHost = requireRasterControl(documentContext, "#raster-histogram-filter");
        this.detailBarHeightHost = requireRasterControl(documentContext, "#raster-histogram-bar-height");
        this.headerStatistics = requireRasterControl(documentContext, "#histogram-header-statistics");
        this.detailStatisticsHost = requireRasterControl(documentContext, "#raster-histogram-statistics-menu");
        this.retryStatisticsButton = requireRasterControl(
            documentContext,
            "#retry-raster-statistics"
        );
        this.histogramList = requireRasterControl(
            documentContext,
            "#raster-histogram-list"
        );
        this.histogramEmpty = requireRasterControl(
            documentContext,
            "#raster-histogram-empty"
        );
        this.histogramDetailLayer = requireRasterControl(
            documentContext,
            "#raster-histogram-detail-layer"
        );
        /** @type {Map<string, HistogramSummaryCard>} */
        this.summaryCards = new Map();
        this.display = documentContext.querySelector("#histogram-display");
        this.overview = documentContext.querySelector("#all-histograms");
        this.inclusion = documentContext.querySelector("#histogram-inclusion");
        this.hiddenLayer = requireRasterControl(documentContext, "#histogram-hidden-layer");
        this.hiddenTitle = requireRasterControl(documentContext, "#histogram-hidden-title");
        this.compare = documentContext.querySelector("#compare-histograms");
        this.choices = documentContext.querySelector("#distribution-pair");
        this.capacity = documentContext.querySelector("#histogram-capacity");
        this.left = documentContext.querySelector("#distribution-left");
        this.right = documentContext.querySelector("#distribution-right");
        this.compare?.addEventListener("click", () => {
            this.comparing = !this.comparing;
            this.showAll = false;
            this.#displayCards();
        });
        this.choices?.addEventListener("change", () => this.#displayCards());
        this.overview?.addEventListener("click", () => {
            this.comparing = false;
            this.showAll = !this.showAll;
            this.#displayCards();
        });
        this.styleEditingEnabled = true;
        this.axisStates = new Map();
        this.patternEnabled = false;
        this.active = true;
        this.categoryExpansions = new Map();
        this.detailAxisControls = null;
        this.detailStatisticsMenu = null;
        this.detailPercentileControls = null;
        this.detailPresentation = null;
        this.detailAxesHost = documentContext.createElement("div");
        this.histogram.append(this.detailAxesHost);
        this.categoryHost = documentContext.createElement("div");
        this.histogram.append(this.categoryHost);
        this.activeHistogramKey = null;
        this.handlers = null;
        this.boundRetryStatistics = this.#handleRetryStatistics.bind(this);
        this.isAvailable = false;
        this.modeIsCompatible = true;
        this.inspectedHidden = false;
        this.samplingAreaMode = "none";
        this.allOutsideBox = false;
    }

    /** Follow the named copy even if its histogram is absent or another copy has the same name.
     * @param {{key:string,label:string,hidden:boolean}|null} layer Inspected copy and whether showing it can restore its histogram.
     * @return {void}
     */
    inspectHistogram(layer) {
        const hidden = layer?.hidden ?? false;
        if (this.inspectedKey === layer?.key && this.inspectedLabel === layer?.label &&
            this.inspectedHidden === hidden) return;
        this.inspectedKey = layer?.key;
        this.inspectedLabel = layer?.label;
        this.inspectedHidden = hidden;
        this.#displayCards();
    }

    /** Stop requesting optional positions while the histogram is in the background.
     * @param {boolean} active Whether the histogram is the visible tool.
     * @return {void}
     */
    setActive(active) {
        if (active === this.active) return;
        this.active = active;
        this.#displayCards();
    }

    /** Identify the displayed copies and their comparison positions without changing the sample or inputs.
     * @return {void}
     */
    #displayCards() {
        if (!this.display) return;
        const keys = [...this.summaryCards.keys()];
        this.compare.hidden = keys.length < 2;
        if (this.compare.hidden || !this.modeIsCompatible) this.comparing = false;
        this.compare.dataset.comparing = String(Boolean(this.comparing));
        this.compare.textContent = this.comparing ? "Back to histogram" : "Compare side by side";
        this.choices.hidden = !this.comparing;
        this.histogramList.classList.toggle("is-comparing", this.comparing);
        if (this.comparing) {
            const first = keys.includes(this.left.value) ? this.left.value :
                keys.includes(this.inspectedKey) ? this.inspectedKey : keys[0];
            const second = this.right.value !== first && keys.includes(this.right.value)
                ? this.right.value : keys.find(key => key !== first);
            for (const [select, selected, other] of [[this.left, first, second], [this.right, second, first]]) {
                const options = keys.map(key => {
                    const option = this.documentContext.createElement("option");
                    option.textContent = this.summaryCards.get(key).label;
                    option.value = key;
                    option.disabled = key === other;
                    return option;
                });
                select.replaceChildren(...options);
                select.value = selected;
            }
        }
        const missing = this.inspectedKey && !this.summaryCards.has(this.inspectedKey);
        const single = this.modeIsCompatible && !this.comparing && (!this.showAll || !keys.length);
        const hidden = single && this.inspectedHidden;
        this.hiddenLayer.hidden = !hidden;
        if (hidden) {
            const title = this.inspectedLabel + " is hidden";
            if (this.hiddenTitle.textContent !== title) this.hiddenTitle.textContent = title;
            if (this.hiddenLayer.dataset.layerKey !== this.inspectedKey) {
                this.hiddenLayer.dataset.layerKey = this.inspectedKey;
            }
        } else delete this.hiddenLayer.dataset.layerKey;
        this.headerStatistics.hidden = !this.modeIsCompatible || hidden;
        this.display.hidden = !this.modeIsCompatible || this.summaryCards.size === 0;
        this.overview.hidden = this.summaryCards.size < 2 && !missing;
        this.overview.textContent = this.showAll ? "Back to histogram" : "Show overview";
        this.inclusion.hidden = !single || hidden || !missing || !this.summaryCards.size;
        if (!this.inclusion.hidden) this.inclusion.textContent =
            `${this.inspectedLabel} isn’t in this sample. Check the sample area or choose Show overview.`;
        this.#updateEmptyMessage();
        for (const [key, card] of this.summaryCards) {
            const wasHidden = card.root.hidden;
            card.root.hidden = this.comparing ? key !== this.left.value && key !== this.right.value :
                hidden || Boolean(this.inspectedKey && !this.showAll && this.inspectedKey !== key);
            card.root.style.order = this.comparing && key === this.right.value ? "1" : "";
            const shown = this.modeIsCompatible && !card.root.hidden;
            const data = card.root.dataset;
            if (!shown) delete data.histogramKey;
            else if (data.histogramKey !== key) data.histogramKey = key;
            if (shown && this.comparing) {
                const axis = key === this.left.value ? "X" : "Y";
                if (data.histogramAxis !== axis) data.histogramAxis = axis;
            } else delete data.histogramAxis;
            if (wasHidden && !card.root.hidden) card.redraw?.();
            card.pattern?.setVisible(single && shown && (keys.length === 1 || key === this.inspectedKey),
                this.patternEnabled, this.active);
        }
    }

    /**
     * Attach direct histogram-control listeners to semantic handlers.
     *
     * @param {RasterHistogramHandlers} handlers Histogram event handlers.
     * @return {void}
     */
    bind(handlers) {
        this.handlers = handlers;
        this.retryStatisticsButton.addEventListener(
            "click",
            this.boundRetryStatistics
        );
    }

    /** Remove every direct listener installed by {@link bind}. @return {void} */
    unbind() {
        this.retryStatisticsButton.removeEventListener(
            "click",
            this.boundRetryStatistics
        );
        for (const card of this.summaryCards.values()) this.#disposeSummaryCard(card);
        this.summaryCards.clear();
        this.clearHistogram();
        this.axisStates.clear();
        this.categoryExpansions.clear();
        this.handlers = null;
    }

    /**
     * Replace changed samples and redraw style edits without replacing controls.
     * Compare presentation values because callers recreate summary objects. Move
     * only out-of-order cards; detaching unchanged inputs would lose browser focus.
     *
     * @param {RasterHistogramSummary[]} summaries Presentation-ready summaries.
     * @param {string|null} activeKey Active retained raster key, or null when
     * analysis is detached from the layer stack.
     * @param {boolean} [allOutsideBox=false] Show a single empty result when
     * every participating original raster missed the sampling box.
     * @param {number} [omitted=0] Eligible copies beyond the automatic sampling limit.
     * @return {void}
     * @throws {TypeError} If a summary violates the view boundary contract.
     */
    renderLayerHistograms(summaries, activeKey, allOutsideBox = false, omitted = 0) {
        if (!Array.isArray(summaries)) {
            throw new TypeError("Raster histogram summaries must be an array");
        }
        const signatures = new Map();
        for (const summary of summaries) {
            const signature = this.#serializeSummaryPresentation(summary);
            if (signatures.has(summary.key)) {
                throw new TypeError("Raster histogram summary keys must be unique");
            }
            signatures.set(summary.key, signature);
        }
        const focusedElement = this.documentContext.activeElement;
        const focusedCard = [...this.summaryCards.values()].find(card => card.root.contains(focusedElement));
        const focusedIndex = focusedCard ? Array.from(this.histogramList.children).indexOf(focusedCard.root) : -1;
        for (const [key, card] of this.summaryCards) {
            if (!signatures.has(key) || signatures.get(key) !== card.signature) {
                this.#disposeSummaryCard(card);
                this.summaryCards.delete(key);
            }
        }
        this.activeHistogramKey = activeKey;
        this.allOutsideBox = allOutsideBox;
        this.automatic = allOutsideBox || summaries.some((summary) => summary.automatic);
        for (const [index, summary] of summaries.entries()) {
            let card = this.summaryCards.get(summary.key);
            if (!card) {
                card = this.#createSummaryCard(summary, signatures.get(summary.key));
                this.summaryCards.set(summary.key, card);
            } else {
                const redraw = JSON.stringify(card.style) !== JSON.stringify(summary.style) ||
                    JSON.stringify(card.percentileControls?.settings) !== JSON.stringify(summary.percentileSettings);
                card.style = summary.style;
                card.percentileControls?.render(summary.statistics, summary.style,
                    summary.percentileSettings, summary.canRescale, summary.percentileMessage, summary.filter);
                if (card.percentileControls && card.statistics !== summary.statistics) {
                    this.#renderSummaryDistribution(card, summary);
                } else if (redraw) card.redraw?.();
            }
            const current = this.histogramList.children[index] ?? null;
            if (current !== card.root) this.histogramList.insertBefore(card.root, current);
        }
        for (const card of this.summaryCards.values()) {
            if (!card.statisticsMenu) continue;
            const host = summaries.length === 1 ? this.headerStatistics : card.root;
            if (card.statisticsMenu.root.parentElement !== host) {
                host.insertBefore(card.statisticsMenu.root, host === card.root ? host.children[1] : null);
            }
        }
        if (this.capacity) {
            this.capacity.hidden = omitted === 0;
            this.capacity.textContent = omitted ?
                `${omitted} visible ${omitted === 1 ? "raster is" : "rasters are"} beyond the automatic histogram limit. Move a layer up to include it.` : "";
        }
        this.#displayCards();
        this.setActiveRasterAvailable(this.isAvailable);
        if (focusedCard) {
            // Reordering can blur a retained input. Removal instead needs a
            // surviving card (or the empty message) as a keyboard destination.
            const target = this.histogramList.contains(focusedElement) ? focusedElement
                : this.summaryCards.get(focusedCard.key)?.root
                    ?? this.histogramList.children[Math.min(focusedIndex, summaries.length - 1)]
                    ?? this.histogramEmpty;
            if (target === this.histogramEmpty) target.setAttribute("tabindex", "-1");
            if (this.documentContext.activeElement !== target) target.focus({ preventScroll: true });
        }
    }

    /** Update existing histogram style shortcuts and color matching, preserving numerical controls.
     * @param {boolean} enabled Whether visitors can change raster appearance.
     * @return {void}
     */
    setStyleEditingEnabled(enabled) {
        this.styleEditingEnabled = enabled;
        this.detailPercentileControls?.setStyleEditingEnabled(enabled);
        for (const card of this.summaryCards.values()) {
            card.percentileControls?.setStyleEditingEnabled(enabled);
        }
    }

    /**
     * Identify the raster represented by the detailed histogram.
     *
     * @param {string} label Readable raster label.
     * @return {void}
     */
    setActiveLayer(label) {
        this.histogramDetailLayer.textContent = label ? `Histogram – ${label}` : "";
        this.histogramDetailLayer.title = label;
    }

    /**
     * Show the detailed histogram for an active raster, or hide it when no
     * raster owns the controls.
     *
     * @param {boolean} isAvailable Whether an active raster can own a result.
     * @return {void}
     */
    setActiveRasterAvailable(isAvailable) {
        this.isAvailable = isAvailable;
        const isVisible = isAvailable && this.modeIsCompatible && !this.automatic;
        this.histogram.hidden = !isVisible;
        this.histogram.setAttribute("aria-hidden", String(!isVisible));
        this.#synchronizeSummaryExpansion();
    }

    /**
     * Set whether the active comparison mode accepts a univariate histogram.
     *
     * @param {boolean} isCompatible Whether the detailed histogram may show.
     * @return {void}
     */
    setModeCompatible(isCompatible) {
        this.modeIsCompatible = isCompatible;
        this.#displayCards();
        this.histogramList.hidden = !isCompatible;
        const isVisible = isCompatible && this.isAvailable && !this.automatic;
        this.histogram.hidden = !isVisible;
        this.histogram.setAttribute("aria-hidden", String(!isVisible));
        this.#synchronizeSummaryExpansion();
    }

    /**
     * Reveal the contextual histogram. By default this preserves focus on the
     * action that initiated sampling; callers may instead focus the chart.
     * The composition root reveals the map-side panel; this adapter must not
     * scroll the page or any sidebar when a map sample completes.
     *
     * @param {boolean} [moveFocus=false] Whether to focus the chart.
     * @return {void}
     */
    showWidget(moveFocus = false) {
        if (!this.isAvailable || !this.modeIsCompatible || this.automatic) {
            return;
        }
        this.histogram.hidden = false;
        this.histogram.setAttribute("aria-hidden", "false");
        this.#synchronizeSummaryExpansion();
        if (moveFocus) {
            this.histogramChart.focus?.();
        }
    }

    /**
     * Hide the histogram presentation while retaining its current result.
     *
     * @return {void}
     */
    hideWidget() {
        this.histogram.hidden = true;
        this.histogram.setAttribute("aria-hidden", "true");
        this.#synchronizeSummaryExpansion();
    }

    /**
     * Refresh the empty histogram message for the chosen sampling mode.
     *
     * @param {"none"|"wholeRaster"|"selectedArea"|"catalogSelection"|"polygonArea"|"vector"} mode
     * Active sampling-area discriminator.
     * @return {void}
     */
    setSamplingAreaMode(mode) {
        this.samplingAreaMode = mode;
        this.#updateEmptyMessage();
    }

    /** Explain why the histogram list is empty. @return {void} */
    #updateEmptyMessage() {
        this.histogramEmpty.hidden = !this.modeIsCompatible || !this.hiddenLayer.hidden || this.summaryCards.size > 0;
        if (this.histogramEmpty.hidden) return;
        if (this.allOutsideBox) {
            this.histogramEmpty.textContent = "No raster layers overlap this sampling box.";
        } else if (this.samplingAreaMode === "vector") {
            this.histogramEmpty.textContent = "Select polygons to sample.";
        } else {
            this.histogramEmpty.textContent = "Show a raster layer to see its histogram.";
        }
    }

    /** Enable statistics retry for an active raster. @return {void} */
    enableActiveRasterActions() {
        this.retryStatisticsButton.disabled = false;
    }

    /** Remove histogram content and hide result-only controls. @return {void} */
    clearStatistics() {
        this.histogram.setAttribute("aria-busy", "false");
        this.histogramStatus.textContent = "";
        this.clearHistogram();
        this.retryStatisticsButton.hidden = true;
    }

    /**
     * Set whether the statistics region is awaiting a response.
     *
     * @param {boolean} isBusy Whether statistics are loading.
     * @return {void}
     */
    setStatisticsBusy(isBusy) {
        this.detailAxisControls?.setEnabled(!isBusy);
        if (this.detailStatisticsMenu) this.detailStatisticsMenu.trigger.disabled = isBusy;
        this.histogram.setAttribute("aria-busy", String(isBusy));
    }

    /**
     * Replace the current user-facing statistics status.
     *
     * @param {string} message Statistics status message.
     * @return {void}
     */
    setStatisticsStatus(message) {
        this.histogramStatus.textContent = message;
    }

    /**
     * Render the fixed-bin histogram using the committed raster style.
     *
     * @param {Object|null} statistics Included distribution, or null while the filter has no result.
     * @param {Object} style Committed raster style.
     * @param {string} [valueUnit=""] Display unit of the sampled raster band.
     * @param {{key:string,settings:import("./percentile-controls-view.js").HistogramPercentileSettings,
     * filter?:import("./percentile-controls-view.js").HistogramFilterPresentation|null,
     * canRescale:boolean,message:string}|null} [percentileContext=null] View identity and optional color-rescaling controls.
     * @return {void}
     */
    renderHistogram(statistics, style, valueUnit = "", percentileContext = null) {
        this.categoryHost.replaceChildren();
        const key = percentileContext?.key ?? JSON.stringify([statistics.collectionId, statistics.itemId]);
        const previous = this.detailPresentation;
        const retain = previous?.key === key && previous.valueUnit === valueUnit &&
            Boolean(this.detailPercentileControls) === (percentileContext !== null);
        if (!retain) {
            this.detailPercentileControls?.dispose();
            this.detailPercentileControls = percentileContext === null ? null
                : new RasterPercentileControlsView(this.documentContext, settings => {
                    this.detailPresentation.redraw?.();
                    this.handlers?.onHistogramPercentiles(key, settings);
                }, valueUnit, choice => this.handlers?.onHistogramFilter(key, choice));
            this.detailPercentileControls?.setStyleEditingEnabled(this.styleEditingEnabled);
            this.detailFilterHost.replaceChildren(...(this.detailPercentileControls ? [this.detailPercentileControls.filterRow] : []));
            this.detailAxesHost.replaceChildren(...(this.detailPercentileControls ? [this.detailPercentileControls.root] : []));
        }
        this.detailPercentileControls?.render(statistics, style, percentileContext.settings,
            percentileContext.canRescale, percentileContext.message, percentileContext.filter);
        if (retain && previous.statistics === statistics) {
            previous.style = style;
            previous.redraw?.();
            return;
        }
        if (!statistics && retain && this.detailAxisControls) {
            this.detailPercentileControls?.replacePlotWithStatus(this.detailBarHeightHost, this.detailAxisControls.navigator.root);
        }
        this.histogramChart.hidden = statistics === null;
        this.detailAxisControls?.navigator.root.remove();
        this.detailAxisControls?.dispose();
        this.detailStatisticsMenu?.dispose();
        const presentation = { key, statistics, style, valueUnit, redraw: null };
        this.detailPresentation = presentation;
        if (!statistics) {
            this.detailAxisControls = null;
            this.detailStatisticsMenu = null;
            this.detailBarHeightHost.replaceChildren();
            clearRasterHistogramChart(this.histogramChart);
            return;
        }
        const { controls, redraw, statisticsMenu } = this.#createAxisControls(key, this.histogramChart, statistics,
            () => presentation.style, valueUnit, () => this.detailPercentileControls?.markers ?? []);
        this.detailStatisticsMenu = statisticsMenu;
        this.detailStatisticsHost.append(statisticsMenu.root);
        this.detailAxisControls = controls;
        this.detailBarHeightHost.replaceChildren(controls.createChartToolbar("", this.detailPercentileControls?.count));
        this.setStatisticsBusy(this.histogram.getAttribute("aria-busy") === "true");
        presentation.redraw = redraw;
        this.detailAxesHost.insertBefore(controls.navigator.root, this.detailPercentileControls?.root ?? null);
    }

    /**
     * Render the active layer's prepared category distribution.
     * @param {import("./categorical-presentation.js").CategoricalAreaPresentation} presentation Category areas and appearance.
     * @return {void}
     */
    renderCategoricalHistogram(presentation) {
        this.clearHistogram();
        this.histogramChart.hidden = true;
        this.categoryHost.append(createCategoricalRasterHistogram(presentation, this.documentContext));
    }

    /** Hide and empty the fixed-bin histogram chart. @return {void} */
    clearHistogram() {
        this.detailAxisControls?.dispose();
        this.detailAxisControls = null;
        this.detailStatisticsMenu?.dispose();
        this.detailStatisticsMenu = null;
        this.detailPercentileControls?.dispose();
        this.detailPercentileControls = null;
        this.detailPresentation = null;
        this.detailBarHeightHost.replaceChildren();
        this.detailFilterHost.replaceChildren();
        this.detailAxesHost.replaceChildren();
        this.categoryHost.replaceChildren();
        this.histogramChart.hidden = true;
        clearRasterHistogramChart(this.histogramChart);
    }

    /**
     * Set whether the statistics retry action is available.
     *
     * @param {boolean} isVisible Whether the retry action should be visible.
     * @return {void}
     */
    setStatisticsRetryVisible(isVisible) {
        this.retryStatisticsButton.hidden = !isVisible;
    }

    /**
     * Validate a summary and identify changes in its displayed data and actions.
     * Continuous distributions with percentile controls can replace only their
     * chart, keeping the cutoff input and its cursor in place while editing.
     *
     * @param {RasterHistogramSummary} summary Incoming view model.
     * @return {string} Presentation values used to decide whether to rebuild a card.
     * @throws {TypeError} If required identity or presentation fields are bad.
     */
    #serializeSummaryPresentation(summary) {
        const allowedStates = new Set(["idle", "loading", "ready", "error"]);
        if (
            summary === null ||
            typeof summary !== "object" ||
            typeof summary.key !== "string" ||
            summary.key === "" ||
            typeof summary.label !== "string" ||
            summary.label === "" ||
            !allowedStates.has(summary.state) ||
            (summary.unavailableMessage !== undefined &&
                typeof summary.unavailableMessage !== "string") ||
            !(
                summary.counts === null ||
                (
                    Array.isArray(summary.counts) &&
                    summary.counts.every(
                        (count) => Number.isFinite(count) && count >= 0
                    )
                )
            )
        ) {
            throw new TypeError("Raster histogram summary is invalid");
        }
        const editable = summary.automatic && summary.percentileSettings;
        return JSON.stringify([
            summary.sourceKey, summary.label, summary.state, editable ? null : summary.counts,
            summary.errorMessage ?? "", summary.unavailableMessage,
            summary.valueUnit ?? "", summary.categorical,
            Boolean(summary.automatic), editable ? null : summary.statistics,
            Boolean(summary.percentileSettings),
            Boolean(summary.canRetry),
        ]);
    }

    /**
     * Construct a raster card and keep its listeners and chart cleanup together.
     * @param {RasterHistogramSummary} summary Validated view model.
     * @param {string} signature Serialized presentation used for reconciliation.
     * @return {HistogramSummaryCard} Owned card resources.
     */
    #createSummaryCard(summary, signature) {
        const container = this.documentContext.createElement("article");
        container.className = "raster-histogram-summary";
        container.setAttribute("aria-label", `Histogram — ${summary.label}`);
        container.setAttribute("tabindex", "-1");
        const card = { key: summary.key, label: summary.label, signature, root: container,
            button: null, chart: null, axisControls: null, statisticsMenu: null, percentileControls: null, listeners: [],
            style: summary.style, redraw: null, statistics: null, toolbar: null, pattern: null };
        const content = summary.automatic
            ? container
            : this.documentContext.createElement("button");
        if (!summary.automatic) {
            content.type = "button";
            content.className = "raster-histogram-summary-select";
            content.setAttribute("aria-controls", "raster-histogram");
            content.setAttribute("aria-expanded", "false");
            content.setAttribute(
                "aria-label",
                `Show detailed histogram for ${summary.label}`
            );
            container.append(content);
            card.button = content;
            this.#bindSummaryAction(card, content, "onSelectHistogram");
        }

        const name = this.documentContext.createElement("span");
        name.className = "raster-histogram-summary-name";
        name.textContent = summary.label;
        name.title = summary.label;
        const status = this.documentContext.createElement("span");
        status.className = "raster-histogram-summary-status";
        status.setAttribute("role", "status");
        const presentationUnavailable = summary.unavailableMessage !== undefined;
        status.textContent = summary.unavailableMessage ?? {
            idle: "Waiting for histogram",
            loading: "Updating histogram…",
            ready: "",
            error: summary.errorMessage
                ? `Histogram unavailable: ${summary.errorMessage}`
                : "Histogram unavailable",
        }[summary.state];
        status.hidden = !presentationUnavailable && summary.state === "ready";
        content.append(name, status);
        if (summary.automatic && summary.percentileSettings) {
            card.percentileControls = new RasterPercentileControlsView(this.documentContext, settings => {
                card.redraw?.();
                this.handlers?.onHistogramPercentiles(card.key, settings);
            }, summary.valueUnit, choice => this.handlers?.onHistogramFilter(card.key, choice), summary.label);
            card.percentileControls.setStyleEditingEnabled(this.styleEditingEnabled);
            card.percentileControls.render(summary.statistics, summary.style,
                summary.percentileSettings, summary.canRescale, summary.percentileMessage, summary.filter);
            content.append(card.percentileControls.filterRow, card.percentileControls.root);
        }
        if (summary.categorical && summary.state === "ready") {
            const chart = createCategoricalRasterHistogram(summary.categorical, this.documentContext, {
                expanded: this.categoryExpansions.get(summary.key) ?? false,
                onExpandedChange: (expanded) => this.categoryExpansions.set(summary.key, expanded),
            });
            // Keep chart buttons outside the optional summary selection button.
            (summary.automatic ? content : container).append(chart);
        } else if (!presentationUnavailable && summary.automatic && summary.state === "ready" && summary.statistics) {
            this.#renderSummaryDistribution(card, summary);
        } else if (!presentationUnavailable && summary.state === "ready" && summary.counts !== null && summary.counts.length > 0) {
            content.append(this.#createSummaryPreview(summary));
        }
        if (summary.automatic && summary.canRetry) {
            const actions = this.documentContext.createElement("div");
            actions.className = "raster-histogram-summary-actions";
            const retry = this.documentContext.createElement("button");
            retry.type = "button";
            retry.className = "secondary-button";
            retry.textContent = "Retry histogram";
            retry.setAttribute("aria-label", `Retry histogram for ${summary.label}`);
            this.#bindSummaryAction(card, retry, "onRetryHistogram");
            actions.append(retry);
            container.append(actions);
        }
        return card;
    }

    /**
     * Replace this layer's plot, sample measures and zoom together, leaving the
     * filter controls attached even when a draft has no matching pixels.
     * @param {HistogramSummaryCard} card Layer card that owns the chart.
     * @param {RasterHistogramSummary} summary Current filtered distribution.
     * @return {void}
     */
    #renderSummaryDistribution(card, summary) {
        card.pattern?.dispose();
        card.pattern = null;
        if (!summary.statistics && card.toolbar) {
            card.percentileControls.replacePlotWithStatus(card.toolbar, card.axisControls.navigator.root);
        }
        card.axisControls?.dispose();
        card.axisControls?.navigator.root.remove();
        card.statisticsMenu?.dispose();
        card.toolbar?.remove();
        if (card.chart) {
            clearRasterHistogramChart(card.chart);
            card.chart.remove();
        }
        card.statistics = summary.statistics;
        if (!summary.statistics) {
            card.axisControls = card.statisticsMenu = card.toolbar = card.chart = card.redraw = null;
            return;
        }
        const chart = this.documentContext.createElementNS("http://www.w3.org/2000/svg", "svg");
        chart.classList.add("raster-histogram-chart");
        if (this.handlers?.onLoadHistogramPattern) {
            card.pattern = new HistogramSpatialPattern(this.documentContext, chart,
                summary.statistics, summary.label, summary.valueUnit ?? "",
                this.handlers.onLoadHistogramPattern, enabled => { this.patternEnabled = enabled; });
        }
        const {controls, redraw, statisticsMenu} = this.#createAxisControls(
            summary.key, chart, summary.statistics, () => card.style, summary.valueUnit,
            () => card.percentileControls?.markers ?? [], card.pattern
        );
        card.axisControls = controls;
        card.chart = chart;
        card.redraw = redraw;
        card.statisticsMenu = statisticsMenu;
        card.toolbar = controls.createChartToolbar(summary.label, card.percentileControls?.count);
        statisticsMenu.trigger.setAttribute("aria-label", "Statistics for " + summary.label);
        controls.navigator.rangeTrigger.setAttribute("aria-label", "Set range… for " + summary.label);
        for (const node of [card.toolbar, chart, ...(card.pattern?.elements ?? []), controls.navigator.root]) {
            card.root.insertBefore(node, card.percentileControls?.root ?? null);
        }
    }

    /**
     * Draw a compact, non-interactive bar preview for one summary.
     *
     * @param {RasterHistogramSummary} summary Ready histogram summary.
     * @return {SVGElement} Accessible-hidden preview SVG.
     */
    #createSummaryPreview(summary) {
        const preview = this.documentContext.createElementNS(
            "http://www.w3.org/2000/svg",
            "svg"
        );
        preview.classList.add("raster-histogram-summary-preview");
        const bins = summary.statistics?.histogram ?? {counts: summary.counts};
        const edges = histogramOverviewEdges(bins);
        preview.setAttribute("viewBox", `0 0 ${edges.at(-1)} 24`);
        preview.setAttribute("preserveAspectRatio", "none");
        preview.setAttribute("aria-hidden", "true");
        const maximum = Math.max(...summary.counts, 1);
        for (const [index, count] of summary.counts.entries()) {
            const height = 22 * count / maximum;
            const bar = this.documentContext.createElementNS(
                "http://www.w3.org/2000/svg",
                "rect"
            );
            bar.setAttribute("x", String(edges[index]));
            bar.setAttribute("y", String(23 - height));
            bar.setAttribute("width", bins.integerBinWidth ? String(edges[index + 1] - edges[index]) : "0.8");
            bar.setAttribute("height", String(height));
            preview.append(bar);
        }
        return preview;
    }

    /**
     * Create the bar-height and zoom controls and repaint the chart with the current raster style.
     * Redrawing preserves the controls' focused inputs, drafts and pending edits.
     * @param {string} key Chart identity.
     * @param {SVGSVGElement} chart Target SVG.
     * @param {Object} statistics Validated sample.
     * @param {()=>import("./style.js").RasterStyle} getStyle Return the current committed raster style.
     * @param {string} valueUnit Value-axis units.
     * @param {()=>Array<{label:string,value:number,color:string}>} [getMarkers] Current percentile inspection markers.
     * @param {HistogramSpatialPattern|null} [pattern] Link only this card's plot to its sample.
     * @return {{controls:ContinuousHistogramControls,redraw:()=>void,statisticsMenu:HistogramStatisticsMenu}} Chart controls, sample measures and a repaint using the current style.
     */
    #createAxisControls(key, chart, statistics, getStyle, valueUnit = "", getMarkers = () => [], pattern = null) {
        if (!this.axisStates.has(key)) this.axisStates.set(key, {measures:new Set(["minimum","mean","median","maximum"])});
        const state = this.axisStates.get(key);
        const statisticsMenu = new HistogramStatisticsMenu(this.documentContext, statistics, valueUnit, state.measures, () => controls.redraw());
        const controls = new ContinuousHistogramControls(
            this.documentContext, statistics, valueUnit, state,
            (range, signal) => this.handlers.onLoadHistogramRange(statistics, range, signal),
            (histogram, axes) => renderRasterHistogramChart(chart, {...statistics, histogram},
                getStyle(), this.documentContext, valueUnit, getMarkers(), axes, {
                    measures: statisticsMenu.visibleMeasures(axes.x.minimum, axes.x.maximum),
                    copy: (value, target) => statisticsMenu.copy(value, target),
                }, pattern ? plot => pattern.setPlot(histogram, plot, getStyle()) : null),
        );
        return {controls, redraw: () => controls.redraw(), statisticsMenu};
    }

    /**
     * Bind one card action and retain its listener for removal with the card.
     * @param {HistogramSummaryCard} card Owning card.
     * @param {HTMLButtonElement} button Action control.
     * @param {keyof RasterHistogramHandlers} handler Semantic callback name.
     * @return {void}
     */
    #bindSummaryAction(card, button, handler) {
        const handleClick = () => this.handlers?.[handler]?.(card.key);
        button.addEventListener("click", handleClick);
        card.listeners.push({ button, handleClick });
    }

    /**
     * Release a removed or changed card's timers, observer and action listeners.
     * Keep axis settings and expanded categories for the next sample.
     * @param {HistogramSummaryCard} card Card being replaced or removed.
     * @return {void}
     */
    #disposeSummaryCard(card) {
        card.pattern?.dispose();
        card.axisControls?.dispose();
        card.statisticsMenu?.dispose();
        card.percentileControls?.dispose();
        if (card.chart) clearRasterHistogramChart(card.chart);
        for (const { button, handleClick } of card.listeners) {
            button.removeEventListener("click", handleClick);
        }
        card.root.remove();
    }

    /** Keep the active detail's copy key and its summary disclosure in sync. @return {void} */
    #synchronizeSummaryExpansion() {
        if (!this.histogram.hidden && this.activeHistogramKey !== null) {
            this.histogram.dataset.histogramKey = this.activeHistogramKey;
        } else delete this.histogram.dataset.histogramKey;
        for (const { button, key } of this.summaryCards.values()) {
            button?.setAttribute(
                "aria-expanded",
                String(key === this.activeHistogramKey && !this.histogram.hidden)
            );
        }
    }

    /** Forward the retry-statistics action. @return {void} */
    #handleRetryStatistics() {
        this.handlers.onRetryStatistics();
    }

}

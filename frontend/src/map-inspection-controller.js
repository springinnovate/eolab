/**
 * @typedef {Object} MapInspectionToolContext
 * @property {string} source Tool-owned source or source-group display label.
 * @property {string} scope Tool-owned spatial or feature scope; empty when inapplicable.
 */

/** A retained subpage, such as an unfinished setup or one run, supplied by its owner.
 * @typedef {{key:string|object,label:string,available:()=>boolean,restore:()=>void}} MapToolPage
 */
/** A tool's resumable panel, independent of the page currently shown by its owner.
 * @typedef {{key:string, label:string, detail:string, restore:()=>void}} OpenPanel
 */
/** @typedef {{name:string, mode:string|null, page:MapToolPage|null, fromFeatures:boolean}} MapTaskVisit */

/** Shared non-modal presentation surface for independent map-side tools. */
export class MapInspectionController {
    /** @type {MapTaskVisit[]} Previous foreground destinations, oldest first. */
    #history = [];
    /** @type {MapTaskVisit|null} Destination being restored without recording another visit. */
    #returningTo = null;
    /** @type {{current:()=>string,available:(mode:string)=>boolean,restore:(mode:string)=>void}|null} */
    #mapModes = null;
    /** @type {boolean} Whether the user is reading a result of an explicit map click. */
    #readingClickResult = false;
    /** @type {Set<(active:boolean)=>void>} Subscribers to the visible result's reading state. */
    #clickResultActivityListeners = new Set();

    /**
     * Bind the tool directory, panel visibility and retained results.
     *
     * @param {Object} dependencies Presentation dependencies.
     * @param {boolean} [dependencies.startCollapsed=false] Leave the full map available until the first inspection.
     * @param {Document} [dependencies.documentContext=document] Owning document.
     * @param {(name:string|null)=>void} [dependencies.onToolRequest] Make room for the named tool or directory.
     * @param {function({open: boolean, expanded: boolean, wide: boolean, tall: boolean, toolbarHeight: number}):void}
     * [dependencies.onLayoutChange] Receives initial layout and subsequent changes.
     * Expanded includes the home directory and task pages. Wide selects
     * the wider vector-chart presentation. Tall gives the histogram more room on a phone.
     * Toolbar height is measured in CSS pixels.
     * Result updates report a change only when they change these states or dimensions.
     */
    constructor({ documentContext = document, startCollapsed = false, onToolRequest = () => {}, onLayoutChange = () => {} } = {}) {
        this.document = documentContext;
        this.onToolRequest = onToolRequest;
        this.onLayoutChange = onLayoutChange;
        this.reportedLayout = null;
        this.root = documentContext.querySelector("#map-inspection");
        this.toolbar = documentContext.querySelector("#map-tools-toolbar");
        this.panels = documentContext.querySelector("#map-inspection-panels");
        this.dockContext = documentContext.querySelector("#map-inspection-context");
        this.tabList = documentContext.querySelector("#map-inspection-tabs");
        this.retainedTasks = documentContext.querySelector("#retained-map-tasks");
        this.panelButton = documentContext.querySelector("#open-panels");
        this.panelCount = documentContext.querySelector("#open-panels-count");
        this.panelList = documentContext.querySelector("#open-panels-list");
        this.panelList.hidden = true;
        this.toolActions = documentContext.querySelector("#workspace-tool-actions");
        this.panShortcut = documentContext.querySelector("#sampler-pan");
        this.mapToolsButton = documentContext.querySelector("#map-tool-chooser");
        this.heatMapExitHint = documentContext.querySelector("#heat-map-exit-hint");
        this.homeHeading = documentContext.querySelector("#task-directory-heading");
        this.backButton = documentContext.querySelector("#map-task-back");
        this.backDestination = documentContext.querySelector("#map-task-back-to");
        this.detailsTab = documentContext.querySelector("#map-inspection-tab-details");
        this.detailsTab.hidden = this.detailsTab.parentElement.hidden = true;
        this.onBack = () => this.#goBack();
        this.backButton.addEventListener("click", this.onBack);
        this.parentButton = documentContext.querySelector("#task-parent");
        this.taskPages = new Map([
            ["heat-map", "#heat-map-page"],
            ["histogram-placement", "#histogram-placement-page"], ["point", "#point-inspection-page"], ["lasso", "#lasso-task-page"],
            ["vector-statistics", "#vector-statistics-page"], ["feature-details", "#vector-feature-details-page"],
            ["feature-summary", "#vector-feature-summary-page"],
        ].map(([name, selector]) => [name, documentContext.querySelector(selector)]));
        /** Show the directory and focus search, or hide it if already visible. @return {void} */
        this.onHome = () => {
            if (this.#directoryVisible) {
                this.hidePanel();
                this.mapToolsButton.focus();
            } else {
                this.#visitPage("home");
                this.findTool.focus();
            }
        };
        this.onParent = () => this.showFeatureInspector();
        this.mapToolsButton.addEventListener("click", this.onHome);
        this.parentButton.addEventListener("click", this.onParent);
        this.pageCommands = new Map([
            ["#open-heat-map", "heat-map"],
            ["#open-vector-statistics", "vector-statistics"],
            ["#open-selected-feature-details", "feature-details"],
            ["#inspect-lasso-feature", "feature-details"],
            ["#open-selected-field-summary", "feature-summary"],
        ].map(([selector, name]) => [documentContext.querySelector(selector), name]));
        this.onPageCommand = event => this.#visitPage(this.pageCommands.get(event.currentTarget));
        for (const command of this.pageCommands.keys()) command.addEventListener("click", this.onPageCommand);
        this.fromFeatures = false;
        this.featureStatus = documentContext.querySelector("#map-click-feature-status");
        /** @type {{lng:number,lat:number}|null} Most recent map click. */
        this.clickPosition = null;
        this.clickResults = ["histogram", "feature"].map(name => ({
            name, button: documentContext.querySelector(name === "feature" ? "#map-inspection-tab-feature" : "#map-click-histogram"),
            snapshot: null, unread: false,
        }));
        this.hasClick = false;
        this.onSummaryClick = event => {
            const entry = this.clickResults.find(({button}) => button === event.currentTarget);
            if (entry && !entry.button.disabled) this.#showTool(entry.name);
        };
        for (const {button} of this.clickResults) button.addEventListener("click", this.onSummaryClick);
        this.collapseButton = documentContext.querySelector("#toggle-map-inspection-dock");
        this.expandButton = documentContext.querySelector("#open-map-tools");
        this.foldedToolName = documentContext.querySelector("#folded-tool-name");
        this.histogram = documentContext.querySelector("#map-histogram-panel");
        this.filter = documentContext.querySelector("#vector-filter-panel");
        this.annotations = documentContext.querySelector("#annotations-panel");
        this.rasterSeries = documentContext.querySelector("#raster-series");
        this.feature = documentContext.querySelector("#vector-feature-inspector");
        this.vectorTimeSeries = documentContext.querySelector(
            "#vector-time-series"
        );
        this.vectorFeatureProfile = documentContext.querySelector(
            "#vector-feature-profile"
        );
        this.map = documentContext.querySelector("#map");
        this.closeButton = documentContext.querySelector("#close-map-histogram");
        this.settingsPanel = documentContext.querySelector("#settings-panel");
        this.openSettingsButton = documentContext.querySelector("#open-settings");
        this.openFeaturesButton = documentContext.querySelector("#open-features");
        /** Open the retained Features destination, including its empty guidance. @return {void} */
        this.onOpenFeatures = () => this.showFeatureInspector();
        this.openFeaturesButton.addEventListener("click", this.onOpenFeatures);
        this.closeSettingsButton = documentContext.querySelector("#close-settings");
        this.tools = [
            { name: "planning", label: "Planning", panel: documentContext.querySelector("#planning-panel"),
                tab: documentContext.querySelector("#map-inspection-tab-planning") },
            { name: "models", label: "Data tools", panel: documentContext.querySelector("#models-panel"),
                dockHeading: documentContext.querySelector("#models-setup-heading"),
                tab: documentContext.querySelector("#map-inspection-tab-models") },
            { name: "settings", label: "Settings", panel: this.settingsPanel },
            { name: "raster-series", label: "Raster statistics", panel: this.rasterSeries, raster: true, resultTab: true,
                tab: documentContext.querySelector("#open-raster-series-dock") },
            { name: "annotations", label: "Polygons", panel: this.annotations,
                tab: documentContext.querySelector("#map-inspection-tab-annotations") },
            {
                name: "histogram",
                label: "Raster histogram", raster: true, resultTab: true,
                panel: this.histogram,
                tab: documentContext.querySelector("#map-click-histogram"),
            },
            {
                name: "feature",
                label: "Features", resultTab: true,
                panel: this.feature,
                tab: documentContext.querySelector("#map-inspection-tab-feature"),
            },
            {
                name: "time-series",
                label: "Compare features",
                panel: this.vectorTimeSeries,
                tab: documentContext.querySelector("#map-inspection-tab-time-series"),
            },
            {
                name: "feature-profile",
                label: "Feature plot",
                panel: this.vectorFeatureProfile,
                tab: documentContext.querySelector("#map-inspection-tab-feature-profile"),
            },
            {
                name: "filter",
                label: "Filter",
                panel: this.filter,
                tab: documentContext.querySelector("#map-inspection-tab-filter"),
            },
        ];
        this.panelTools = this.tools.filter(tool => tool.tab);
        for (const tool of this.panelTools) {
            tool.badge = documentContext.querySelector(`#${tool.name}-open`);
            const detail = documentContext.createElement("small");
            detail.className = "retained-task-context";
            detail.id = tool.tab.id + "-context";
            tool.tab.parentElement.append(detail);
            const describedBy = [tool.tab.getAttribute("aria-describedby"), detail.id].filter(Boolean).join(" ");
            tool.tab.setAttribute("aria-describedby", describedBy);
            tool.detail = detail;
        }
        this.isOpen = true;
        this.activeTool = "home";
        this.root.showPopover();
        this.activationOrder = [];
        this.minimized = startCollapsed;
        this.expandView = documentContext.querySelector("#expand-inspection");
        this.toggleDetail = () => this.setDetail(this.root.dataset.detail !== "true");
        this.expandView?.addEventListener("click", this.toggleDetail);
        this.findTool = documentContext.querySelector("#find-tool");
        this.dataToolResult = documentContext.querySelector("#open-matching-data-tools");
        this.searchRevision = 0;
        const status = documentContext.querySelector("#no-matching-tools");
        /** Filter commands immediately and show library matches only for the latest search.
         * @return {Promise<void>} Completes when discovery settles or the directory is cleared.
         */
        this.filterCommands = async () => {
            const revision = ++this.searchRevision;
            const query = this.findTool.value.trim(), search = query.toLowerCase();
            const actions = this.toolActions.querySelectorAll(".workspace-tool-action, #sampler-pan");
            let matches = 0;
            for (const action of actions) {
                const match = action.textContent.toLowerCase().includes(search);
                action.classList.toggle("outside-search", !match);
                if (match && !action.hidden) matches++;
            }
            this.dataToolResult.hidden = true;
            status.hidden = matches !== 0;
            if (!query || !this.findDataTools) {
                status.textContent = "No matching tools";
                return;
            }
            status.textContent = "Checking Data tools…";
            let names;
            try {
                names = await this.findDataTools(query);
            } catch {
                if (revision !== this.searchRevision) return;
                status.hidden = false;
                status.textContent = "Couldn’t check Data tools. Try the search again.";
                return;
            }
            if (revision !== this.searchRevision) return;
            status.hidden = matches !== 0 || names.length !== 0;
            status.textContent = "No matching tools";
            if (names.length) {
                documentContext.querySelector("#matching-data-tools-name").textContent =
                    names.length === 1 ? names[0] : names.length + " matching tools";
                this.dataToolResult.hidden = false;
            }
        };
        /** Open the matching library without choosing a setup. @return {void} */
        this.openMatches = () => {
            if (!this.dataToolResult.hidden) this.openDataTools(this.findTool.value.trim());
        };
        this.dataToolResult.addEventListener("click", this.openMatches);
        /** Reveal the directory without moving the caret or discarding a folded search. @return {void} */
        this.onSearchFocus = () => {
            if (!this.#directoryVisible) this.#visitPage("home");
        };
        this.findTool.addEventListener("focus", this.onSearchFocus);
        this.findTool.addEventListener("input", this.filterCommands);
        this.activityListeners = new Set();
        this.selectionListeners = new Set();
        this.reportedSelection = null;
        this.reportedVisibleTool = null;
        /** @type {ReturnType<typeof setTimeout>|null} Expiry of the explicit destination cue. */
        this.toolAttentionTimer = null;
        this.onClose = () => this.closeHistogram();
        /** Open Settings from Tools and move keyboard focus into its panel. @return {void} */
        this.onOpenSettings = () => this.showSettings();
        /** Close Settings, restore the preceding view and focus the Tools chooser. @return {void} */
        this.onCloseSettings = () => {
            this.#hideTool("settings");
            this.#focusActiveTabOrChooser();
        };
        this.openSettingsButton.addEventListener("click", this.onOpenSettings);
        this.closeSettingsButton.addEventListener("click", this.onCloseSettings);
        /** Collapse or restore all Map tools controls and focus the matching disclosure.
         * @param {MouseEvent} event Activation of the visible panel button.
         * @return {void}
         */
        this.onTogglePanel = event => {
            if (event.currentTarget === this.collapseButton) {
                this.hidePanel();
                this.#focusActiveTabOrChooser();
                return;
            }
            this.minimized = false;
            this.onToolRequest(this.activeTool);
            this.#renderDock();
            this.collapseButton.focus();
        };
        this.onTabClick = (event) => {
            const tool = this.tools.find(({ tab }) => tab === event.currentTarget);
            if (tool.panel.hidden) return;
            if (tool.switchTarget && tool.page.key !== tool.switchTarget.key) tool.switchTarget.restore();
            this.#activateTool(tool.name);
        };
        this.onTogglePanels = () => this.#showPanelList(this.panelList.hidden, true);
        this.onLeavePanels = event => {
            if (!this.panelList.hidden && !this.retainedTasks.contains(event.target)) this.#showPanelList(false);
        };
        this.onPanelEscape = event => {
            if (event.key !== "Escape" || this.panelList.hidden) return;
            event.preventDefault();
            event.stopPropagation();
            this.#showPanelList(false, true);
        };
        this.onPanelAction = event => {
            if (event.target.classList.contains("open-view-close")) {
                if (this.retainedTasks.hidden) this.#focusActiveTabOrChooser();
                else this.#showPanelList(true, true);
            } else if (event.target.classList.contains("open-view-button")) {
                this.#showPanelList(false);
                if (event.target !== this.detailsTab) this.#focusPageTitle();
            }
        };
        this.panelButton.addEventListener("click", this.onTogglePanels);
        this.tabList.addEventListener("click", this.onPanelAction);
        this.document.addEventListener("keydown", this.onPanelEscape, true);
        this.document.addEventListener("pointerdown", this.onLeavePanels);
        this.document.addEventListener("focusin", this.onLeavePanels);
        /** Move from toolbar search to a visible command or dismiss the focused panel.
         * Leave Escape to a focused option so the native picker closes before the panel.
         * @param {KeyboardEvent} event Key pressed in the document.
         * @return {void}
         */
        this.onKeydown = (event) => {
            if (this.#directoryVisible && this.document.activeElement === this.findTool &&
                !event.isComposing && (event.key === "ArrowDown" || event.key === "Enter")) {
                const first = [...this.toolActions.querySelectorAll("button:enabled")]
                    .find(button => button.checkVisibility({visibilityProperty: true}));
                if (first) {
                    event.preventDefault();
                    first.focus();
                    if (event.key === "Enter") first.click();
                }
                return;
            }
            if (event.key !== "Escape" || this.document.activeElement?.tagName === "OPTION") return;
            if (this.#directoryVisible && (this.document.activeElement === this.findTool ||
                this.root.contains(this.document.activeElement))) {
                event.preventDefault();
                event.stopPropagation();
                this.hidePanel();
                this.mapToolsButton.focus();
                return;
            }
            if (this.activeTool === "settings" && this.settingsPanel.contains(this.document.activeElement)) {
                event.preventDefault();
                event.stopPropagation();
                this.onCloseSettings();
                return;
            }
            if (this.histogram.hidden ||
                !(this.histogram.contains(this.document.activeElement) ||
                    this.document.activeElement === this.closeButton)) return;
            event.preventDefault();
            event.stopPropagation();
            this.closeHistogram();
        };
        this.closeButton.addEventListener("click", this.onClose);
        this.collapseButton.addEventListener("click", this.onTogglePanel);
        this.expandButton.addEventListener("click", this.onTogglePanel);
        for (const { tab } of this.panelTools.filter(tool => !tool.resultTab)) {
            tab.addEventListener("click", this.onTabClick);
        }
        this.document.addEventListener("keydown", this.onKeydown);
        this.#showPanelList(false);
        this.#renderDock();
        const ResizeObserverClass = documentContext.defaultView?.ResizeObserver;
        this.dockObserver = ResizeObserverClass
            ? new ResizeObserverClass(() => {
                this.syncVisibility();
                this.#reportLayoutChange();
            })
            : null;
        this.dockObserver?.observe(this.root);
        this.dockObserver?.observe(this.toolActions);
        this.dockObserver?.observe(this.toolbar);
    }

    /** Reveal open work or dismiss the list without visiting another page.
     * @param {boolean} show Whether to display the list.
     * @param {boolean} [focus=false] Move keyboard focus into the list or back to its trigger.
     * @return {void}
     */
    #showPanelList(show, focus = false) {
        this.panelList.hidden = !show;
        if (show) this.panelList.showPopover?.();
        else this.panelList.hidePopover?.();
        this.panelButton.setAttribute("aria-expanded", String(show));
        if (!focus) return;
        if (!show) { this.panelButton.focus(); return; }
        const open = this.panelTools.filter(tool => !tool.tab.hidden);
        const current = open.find(tool => tool.tab.getAttribute("aria-current") === "page");
        (current?.tab ?? open[0]?.tab ?? this.detailsTab).focus();
    }

    /**
     * Hide the task panel without changing the current task or moving focus.
     * The invoking command chooses where the keyboard should go next.
     * @return {void}
     */
    hidePanel() {
        this.minimized = true;
        this.#renderDock();
    }

    /** Connect the directory to the map's available Data tools after setup.
     * @param {(query:string)=>Promise<string[]>} find Return matching names in library order.
     * @param {(query:string)=>void} open Show the library filtered to the entered text.
     * @return {void}
     */
    setDataToolSearch(find, open) {
        this.findDataTools = find;
        this.openDataTools = open;
        if (this.findTool.value) this.filterCommands();
    }

    /**
     * Open the tool directory and focus its heading or the requested command.
     * @param {string} [command] Selector of the command to reveal.
     * @return {void}
     */
    showToolActions(command) {
        this.findTool.value = "";
        this.filterCommands();
        this.#visitPage("home");
        const target = command && this.toolActions.querySelector(command);
        (target || this.homeHeading).focus();
    }

    /** Keep navigation on the cutoff editor until exit, including while the dock is hidden.
     * @return {boolean} Whether Heat map owns the dock.
     */
    get #heatMapOpen() { return this.activeTool === "heat-map"; }

    /** @return {boolean} Whether the directory is on screen, including in Pan mode. */
    get #directoryVisible() { return this.reportedVisibleTool === "home" || this.reportedVisibleTool === "pan"; }

    /** Return to the chooser without reopening a hidden dock or adding Heat map to Back history.
     * @return {void}
     */
    closeHeatMapPage() {
        this.activeTool = "home";
        this.#renderDock();
        const launcher = this.document.querySelector("#open-heat-map");
        (this.minimized ? this.mapToolsButton : launcher.hidden ? this.homeHeading : launcher).focus();
    }

    /** Restore the previous tool when a directory command opens outside the panel.
     * Leave the directory visible if there is no previous task.
     * @returns {void}
     */
    returnFromDirectory() {
        if (this.activeTool === "home") this.#goBack();
    }

    /** Connect the map owner's current pointer choice, availability and restoration to panel visits.
     * @param {{current:()=>string,available:(mode:string)=>boolean,restore:(mode:string)=>void}} modes Map-mode operations supplied by composition.
     * @return {void}
     */
    bindMapModeHistory(modes) { this.#mapModes = modes; }

    /** Show the directory with Pan selected as a destination that Back can return to. @return {void} */
    showPanMap() { this.#visitPage("pan"); }

    /** Remember the foreground task before a keyboard shortcut changes just its pointer.
     * @return {void}
     */
    rememberPointerChange() {
        this.#rememberCurrent();
        this.#renderDock();
    }

    /** Present a tool-owned subpage and retain its previous location when it was in the foreground.
     * @param {string} name Retained tool name.
     * @param {MapToolPage} page Current location and the owner's operations for returning to it.
     * @param {OpenPanel|null} [switchTarget=null] Resumable work to offer in Panels, even on another page.
     * @return {void}
     */
    setToolPage(name, page, switchTarget = null) {
        const tool = this.#tool(name);
        const changed = tool.page?.key !== page.key;
        if (changed && tool.page && this.activeTool === name) this.#rememberCurrent();
        const previousLabel = tool.page?.label;
        const panelChanged = tool.switchTarget?.key !== switchTarget?.key ||
            tool.switchTarget?.label !== switchTarget?.label || tool.switchTarget?.detail !== switchTarget?.detail;
        tool.page = page;
        tool.switchTarget = switchTarget;
        if (changed || previousLabel !== page.label || panelChanged) {
            tool.context = { source: page.label, scope: "" };
            this.#renderDock();
        } else {
            this.refreshBackButton();
        }
    }

    /** Remember the tool page behind a link and reveal it again when details return focus.
     * @param {string} name Open tool with a page registered through setToolPage.
     * @param {HTMLElement} button Link that opened the details.
     * @returns {()=>HTMLElement|null} Restore the page and locate the link or its replacement heading.
     * Closed tools and unavailable pages yield no focus target.
     * @throws {RangeError} If the tool name is unknown.
     */
    capturePageOpener(name, button) {
        const tool = this.#tool(name);
        const page = tool.page;
        return () => {
            if (this.#heatMapOpen || tool.panel.hidden || !page.available()) return null;
            this.#activateTool(name);
            if (tool.page.key !== page.key) page.restore();
            return button.isConnected ? button : this.#pageFocusTarget();
        };
    }

    /** Remember distinct foreground visits, skipping detours through the tool directory.
     * @return {void}
     */
    #rememberCurrent() {
        if (this.#returningTo || !this.activeTool || this.activeTool === "home" || this.#heatMapOpen) return;
        const page = this.tools.find(tool => tool.name === this.activeTool)?.page ?? null;
        const mode = this.#mapModes?.current() ?? null;
        const visit = { name: this.activeTool, page, mode, fromFeatures: this.fromFeatures };
        this.#history = this.#history.filter(entry => this.#canRestoreVisit(entry));
        if (!this.#canRestoreVisit(visit)) return;
        const last = this.#history.at(-1);
        if (last?.name === visit.name && last.page?.key === page?.key && last.mode === mode) return;
        this.#history.push(visit);
        if (this.#history.length > 10) this.#history.shift();
    }

    /** Record leaving a task, skipping the intermediate square-placement page and a reselected directory entry.
     * @param {string} next Destination about to become visible.
     * @return {void}
     */
    #leaveFor(next) {
        if (this.#returningTo || next === this.activeTool) return;
        if (this.activeTool === "home") {
            const last = this.#history.at(-1);
            if (last?.name === next && last.page?.key === this.tools.find(tool => tool.name === next)?.page?.key) {
                this.#history.pop();
            }
        } else if (this.activeTool !== "histogram-placement" || next !== "histogram") {
            this.#rememberCurrent();
        }
    }

    /** Check that the owner can reopen the page and any pointer required by that task.
     * Ordinary tools can reopen with the current pointer if the old one is no longer allowed.
     * @param {MapTaskVisit} visit Previous task and pointer choice.
     * @return {boolean} Whether this visit is still reachable.
     */
    #canRestoreVisit(visit) {
        if (visit.page && !visit.page.available()) return false;
        const pointerTask = ["pan", "point", "histogram-placement", "histogram", "lasso"].includes(visit.name);
        return !pointerTask || !visit.mode || this.#mapModes.available(visit.mode);
    }

    /** Find the last available visit that would change the foreground task or pointer.
     * @param {boolean} [includeCurrent=false] Include a provisional fallback chosen while closing the foreground tool.
     * @return {MapTaskVisit|undefined} Restorable destination, if any.
     */
    #previousVisit(includeCurrent = false) {
        if (this.#heatMapOpen) return undefined;
        const key = this.tools.find(tool => tool.name === this.activeTool)?.page?.key;
        const mode = this.#mapModes?.current() ?? null;
        return this.#history.findLast(visit =>
            this.#canRestoreVisit(visit) && (includeCurrent || visit.name !== this.activeTool || visit.page?.key !== key ||
                (visit.mode && visit.mode !== mode && this.#mapModes.available(visit.mode))));
    }

    /** Update the accessible name and tooltip for Back with the last available destination.
     * @return {void}
     */
    refreshBackButton() {
        const previous = this.#previousVisit();
        this.backButton.hidden = !previous;
        if (previous) {
            const tool = this.tools.find(candidate => candidate.name === previous.name);
            const label = previous.page?.label ?? tool?.label ??
                (previous.name === "pan" ? "Pan map" : this.taskPages.get(previous.name).querySelector("h2")?.textContent || "task");
            this.backDestination.textContent = "Back to " + label;
        }
    }

    /** Restore a retained page and its pointer mode, leaving draft inputs and map edits with their owners.
     * @param {boolean} [closingTool=false] Consume the preceding visit as the replacement for a closed tool, preserving outside focus.
     * @return {boolean} Whether a destination was restored.
     */
    #goBack(closingTool = false) {
        const visit = this.#previousVisit(closingTool);
        if (!visit) {
            this.refreshBackButton();
            return false;
        }
        this.#history.length = this.#history.indexOf(visit);
        this.#returningTo = visit;
        try {
            if (visit.mode && visit.mode !== this.#mapModes.current() && this.#mapModes.available(visit.mode)) {
                this.#mapModes.restore(visit.mode);
            }
            const name = visit.name === "histogram-placement" && !this.histogram.hidden ? "histogram" : visit.name;
            const tool = this.tools.find(candidate => candidate.name === name);
            if (visit.page && visit.page.key !== tool?.page?.key) visit.page.restore();
            if (tool) this.#activateTool(name);
            else this.#visitPage(name);
            if (!closingTool) {
                if (name === "pan") this.map.focus({ preventScroll: true });
                else this.#focusPageTitle();
            }
        } finally {
            this.#returningTo = null;
        }
        return true;
    }

    /** Show the restored box result or start choosing an area without leaving obsolete results in Back or Panels.
     * @param {boolean} hasSampledSquare Whether the raster viewer has a current sampling square.
     * @return {void}
     */
    inspectAreaHistogram(hasSampledSquare) {
        if (hasSampledSquare) this.showHistogram();
        else {
            this.#visitPage("histogram-placement");
            this.closeHistogram(false);
        }
    }

    /** Open the page for drawing a selection on one vector layer. @return {void} */
    showLasso() { this.#visitPage("lasso"); }

    /** Open the page for an individual map location. @return {void} */
    showPointInspection() { this.#visitPage("point"); }

    /** Show a directory page and preserve the underlying tool results.
     * @param {string} name Directory destination.
     * @return {void}
     */
    #visitPage(name) {
        if (this.#heatMapOpen && name !== "heat-map") return;
        this.onToolRequest(name);
        const moveFocus = this.root.contains(this.document.activeElement);
        this.#leaveFor(name);
        this.fromFeatures = this.#returningTo?.fromFeatures ??
            (this.activeTool === "feature" && ["feature-details", "feature-summary"].includes(name));
        this.activeTool = name;
        if (!this.#returningTo) this.minimized = false;
        this.#renderDock();
        if (moveFocus && !this.#returningTo && name !== "home" && name !== "pan") this.#focusPageTitle();
    }

    /** Move keyboard focus into the current page after explicit panel navigation. @return {void} */
    #focusPageTitle() {
        this.#pageFocusTarget().focus();
    }

    /** Find the active page's visible heading in the dock header or panel, falling back to the tool chooser.
     * @returns {HTMLElement} Keyboard destination for the foreground tool.
     */
    #pageFocusTarget() {
        const tool = this.tools.find(tool => tool.name === this.activeTool);
        if (tool?.dockHeading && !tool.dockHeading.hidden) return tool.dockHeading;
        const panel = this.taskPages.get(this.activeTool) ?? tool?.panel;
        const headings = panel?.querySelectorAll('h2, h3[tabindex="-1"]') ?? [];
        const heading = Array.from(headings).find(node => !node.closest("[hidden]"));
        if (heading) heading.tabIndex = -1;
        return heading ?? this.mapToolsButton;
    }

    /**
     * Reveal histogram results and identify how many visible rasters participated.
     *
     * @param {number|null} [resultCount=null] Visible raster result count.
     * @param {Object} [options] Presentation options.
     * @param {boolean} [options.activate=true] Whether to activate the tab.
     * @return {void}
     */
    showHistogram(resultCount = null, options = {}) {
        if (resultCount !== null) {
            this.#validateCount(resultCount);
        }
        this.#setToolLabel(
            "histogram",
            "Raster histogram",
            resultCount === null ? "" : String(resultCount) + " raster results"
        );
        this.#showTool("histogram", options);
    }

    /**
     * Hide histogram results and optionally return focus to the map.
     *
     * @param {boolean} [moveFocus=true] Whether to restore focus to the map.
     * @return {void}
     */
    closeHistogram(moveFocus = true) {
        if (this.histogram.hidden) return;
        this.#hideTool("histogram");
        if (moveFocus) this.map.focus();
    }

    /** Update the filter editor's accessible target after a rename without navigating.
     * @param {string} layerLabel Current display name of the filtered layer.
     * @return {void}
     */
    updateFilterName(layerLabel) {
        this.#setToolLabel("filter", "Filter", `Filter ${layerLabel}`);
        this.setToolContext("filter", { source: layerLabel, scope: "" });
    }

    /**
     * Reveal a dedicated layer filter editor.
     * @param {string} layerLabel User-facing retained layer label.
     * @return {void}
     * @throws {TypeError} When the layer label is not a string.
     */
    showFilter(layerLabel) {
        this.updateFilterName(layerLabel);
        this.#showTool("filter");
    }

    /**
     * Retain display-only context supplied by a tool owner through composition.
     * Updating an inactive tool does not open it, change analytical scope, or move focus.
     * @param {string} name Existing tool's stable presentation identity.
     * @param {MapInspectionToolContext|null} context Source/scope labels, or null to clear.
     * @return {void}
     * @throws {RangeError} When the tool is unknown.
     * @throws {TypeError} When supplied display labels are not strings.
     */
    setToolContext(name, context) {
        const tool = this.#tool(name);
        if (context !== null && (typeof context !== "object" ||
            typeof context.source !== "string" || typeof context.scope !== "string")) {
            throw new TypeError("Map tool context requires source and scope display strings.");
        }
        if (tool.context?.source === context?.source && tool.context?.scope === context?.scope) return;
        tool.context = context === null ? null : { source: context.source, scope: context.scope };
        this.#renderDock();
    }

    /** Reveal annotation tools without changing other tools or their data. @return {void} */
    showAnnotations() { this.#showTool("annotations"); }

    /** Close annotation tools while retaining their controls. @return {void} */
    hideAnnotations() { this.#hideTool("annotations"); }

    /** Reveal raster-series plotting without changing peer data. @return {void} */
    showRasterSeries() { this.#showTool("raster-series"); }

    /** Close raster-series plotting while retaining its settings. @return {void} */
    hideRasterSeries() { this.#hideTool("raster-series"); }

    /** Reveal Data tools without changing any model draft or accepted job. @return {void} */
    showModels() { this.#showTool("models"); }

    /** Hide Data tools while its controller retains setup and run observation. @return {void} */
    hideModels() { this.#hideTool("models"); }

    /** Open Settings from Tools or the workspace notice and focus its controls. @return {void} */
    showSettings() {
        if (this.#heatMapOpen) return;
        this.#showTool("settings");
        this.settingsPanel.focus();
    }

    /** Reveal Planning while retaining peer tools and their settings. @return {void} */
    showPlanning() { this.#showTool("planning"); }

    /** Hide Planning while its controller retains the edited tool. @return {void} */
    hidePlanning() { this.#hideTool("planning"); }


    /**
     * Briefly highlight the visible tool's header after an explicit shortcut.
     * Composition calls this after the target owner opens its destination, which
     * may be the ordinary Style editor, paired styles, or annotation controls.
     * Repeated calls restart the cue without moving focus or changing tool data.
     * @return {void}
     */
    highlightActiveTool() {
        this.#clearToolAttention();
        if (!this.isOpen || this.minimized || this.activeTool === "home") return;
        // Commit removal before re-adding so an already visible cue restarts.
        void this.root.offsetWidth;
        this.root.classList.add("is-tool-highlighted");
        this.toolAttentionTimer = setTimeout(() => this.#clearToolAttention(), 900);
    }

    /** Clear a shortcut cue and its pending expiry. @return {void} */
    #clearToolAttention() {
        clearTimeout(this.toolAttentionTimer);
        this.toolAttentionTimer = null;
        this.root.classList.remove("is-tool-highlighted");
    }

    /** Hide the filter editor without closing other tools. @return {void} */
    hideFilter() {
        this.#hideTool("filter");
        this.#resetToolLabel("filter");
    }

    /**
     * Reveal vector feature results without changing retained map layers.
     *
     * @param {Object} [options] Presentation options.
     * @param {boolean} [options.activate=true] Whether to activate the tab.
     * @return {void}
     */
    showFeatureInspector(options = {}) {
        this.#showTool("feature", options);
    }

    /** Begin one click's presentation without changing the user's foreground tool.
     * Result owners retain cancellation and data; this stores only display state.
     * @param {{lng:number,lat:number}} position Accepted map-click position.
     * @return {void}
     */
    beginMapClick(position) {
        this.hasClick = true;
        this.clickPosition = { lng: position.lng, lat: position.lat };
        for (const entry of this.clickResults) {
            if (entry.name === "feature") continue;
            entry.snapshot = null;
            entry.unread = false;
        }
        this.#renderDock();
    }

    /**
     * Keep the visible click result readable after a user samples the map. Call once the
     * click's synchronous tool selections have settled, before asynchronous results arrive.
     * Closing, minimizing or switching away ends the reading session.
     * @return {void}
     */
    keepVisibleClickResultReadable() {
        this.#setClickResultActivity(!this.minimized && (this.activeTool === "point" || this.clickResults.some(entry => entry.name === this.activeTool)));
    }

    /** Subscribe to reading a foreground map-click result, including the current state.
     * @param {(active:boolean)=>void} listener Receives true while the result should stay readable.
     * @return {()=>void} Stop receiving reading-state changes.
     */
    subscribeClickResultActivity(listener) {
        this.#clickResultActivityListeners.add(listener);
        listener(this.#readingClickResult);
        return () => this.#clickResultActivityListeners.delete(listener);
    }

    /** Notify presentation listeners when a map-click reading session starts or ends.
     * @param {boolean} active Whether the current result is still being read.
     * @return {void}
     */
    #setClickResultActivity(active) {
        if (active === this.#readingClickResult) return;
        this.#readingClickResult = active;
        for (const listener of this.#clickResultActivityListeners) listener(active);
    }

    /** Present an owning analysis stream's current, already stale-checked status.
     * @param {"histogram"|"feature"} name Result stream.
     * @param {{state:"loading"|"ready"|"empty"|"error"|"invalidated",message?:string,
     * position?:Readonly<{lng:number,lat:number}>|null}|null} snapshot Feature snapshots
     * include their status and can describe a previous point or a Lasso with null
     * position. They do not require a map click. A null snapshot clears the result.
     * @return {void}
     * @throws {TypeError} For an invalid stream or presentation snapshot.
     */
    setClickResult(name, snapshot) {
        const entry = this.clickResults.find(result => result.name === name);
        if (!entry || (snapshot !== null && (![
            "loading", "ready", "empty", "error", "invalidated",
        ].includes(snapshot.state) || (name === "feature" && typeof snapshot.message !== "string")))) {
            throw new TypeError("Invalid map-click result presentation.");
        }
        if (!this.hasClick && name !== "feature") return;
        const changed = JSON.stringify(entry.snapshot) !== JSON.stringify(snapshot);
        entry.snapshot = snapshot === null ? null : {...snapshot};
        if (snapshot === null || snapshot.state === "loading") entry.unread = false;
        if (changed && snapshot !== null && ["ready", "error"].includes(snapshot.state)) {
            entry.unread = snapshot !== null && (this.activeTool !== name || this.minimized);
        }
        this.#renderDock();
    }

    /** Update the result buttons and the Features status in the shared header.
     * Histogram cards display progress and failures for their own layers.
     * @return {void}
     */
    #renderResultNavigation() {
        for (const entry of this.clickResults) {
            const {name, button, snapshot} = entry;
            const tool = this.#tool(name);
            const loading = snapshot?.state === "loading";
            button.disabled = false;
            button.setAttribute("data-unread", String(entry.unread));
            button.setAttribute("data-loading", String(loading));
            if (entry.unread) button.setAttribute("aria-description", "New results");
            else button.removeAttribute("aria-description");
            if (name === "feature") {
                this.featureStatus.textContent = snapshot === null ? "" : snapshot.message + (entry.unread ? " · New results" : "");
                this.featureStatus.hidden = snapshot === null || this.minimized || this.activeTool !== "feature" ||
                    !(["error", "invalidated"].includes(snapshot.state) ||
                        (loading && this.activeTool === name));
                if (snapshot !== null) button.title = this.featureStatus.textContent;
            }
            tool.panel.setAttribute("data-inspection-loading", String(loading));
        }
    }

    /**
     * Present the number of features in the inspector-owned selection.
     *
     * @param {number} resultCount Number of inspected vector features.
     * @param {Object} [options] Presentation options.
     * @param {boolean} [options.loading=false] Whether peer requests remain active.
     * @return {void}
     */
    setFeatureResultCount(resultCount, { loading = false } = {}) {
        this.#validateCount(resultCount);
        if (typeof loading !== "boolean") {
            throw new TypeError("Feature loading state must be boolean.");
        }
        if (loading && resultCount === 0) {
            this.#setToolLabel(
                "feature", "Features…", "Inspecting vector features"
            );
        } else {
            const noun = resultCount === 1 ? "feature" : "features";
            this.#setToolLabel(
                "feature",
                `Features · ${resultCount}${loading ? "…" : ""}`,
                loading
                    ? `${resultCount} ${noun} found; vector inspection continues`
                    : `${resultCount} ${noun} selected`
            );
        }
        this.#renderDock();
    }

    /**
     * Hide vector feature results without changing any other map-side tool.
     *
     * @return {void}
     */
    hideFeatureInspector() {
        this.#hideTool("feature");
    }

    /** Reveal selected-feature analysis as the active series presentation. @return {void} */
    showVectorTimeSeries() {
        this.#closeToolState("feature-profile");
        this.#showTool("time-series");
    }

    /**
     * Identify the field-across-features presentation in its retained dock tab.
     *
     * @param {{label:string,title:string}|null} identity Plot identity, or null
     * to restore the stable base label.
     * @return {void}
     */
    setVectorTimeSeriesIdentity(identity) {
        this.#setToolIdentity("time-series", identity);
    }

    /**
     * Hide vector time-series analysis without clearing its retained settings.
     *
     * @param {boolean} [moveFocus=false] Restore focus to the map.
     * @return {void}
     */
    hideVectorTimeSeries(moveFocus = false) {
        this.#hideTool("time-series");
        if (moveFocus) this.map.focus();
    }

    /** Reveal feature-field analysis as the active series presentation. @return {void} */
    showVectorFeatureProfile() {
        this.#closeToolState("time-series");
        this.#showTool("feature-profile");
    }

    /**
     * Identify the single-feature field presentation in its retained dock tab.
     *
     * @param {{label:string,title:string}|null} identity Plot identity, or null
     * to restore the stable base label.
     * @return {void}
     */
    setVectorFeatureProfileIdentity(identity) {
        this.#setToolIdentity("feature-profile", identity);
    }

    /**
     * Hide feature-field analysis without clearing its per-source settings.
     *
     * @param {boolean} [moveFocus=false] Restore focus to the map.
     * @return {void}
     */
    hideVectorFeatureProfile(moveFocus = false) {
        this.#hideTool("feature-profile");
        if (moveFocus) this.map.focus();
    }

    /**
     * Reveal and activate one retained map tool.
     *
     * @param {string} name Stable presentation name from this controller's tool set.
     * @param {Object} [options] Presentation options.
     * @param {boolean} [options.activate=true] Activate, or retain the current foreground tool.
     * @return {void}
     */
    #showTool(name, { activate = true } = {}) {
        if (typeof activate !== "boolean") throw new TypeError("Tool activation must be boolean.");
        const tool = this.#tool(name);
        tool.panel.hidden = false;
        if (activate) this.#activateTool(name);
        else this.#renderDock();
    }

    /**
     * Close one retained map tool and activate the most recently used survivor.
     * If the closed panel held keyboard focus, move it to the surviving tab or chooser.
     *
     * @param {string} name Stable presentation name from this controller's tool set.
     * @return {void}
     */
    #hideTool(name) {
        const tool = this.#tool(name);
        const focused = this.document.activeElement;
        const panelHadFocus = tool.panel.contains(focused) || tool.dockHeading?.contains(focused) || tool.tab?.parentElement.contains(focused);
        const closingForeground = this.activeTool === name;
        this.#closeToolState(name);
        if (!closingForeground || !this.#goBack(true)) this.#renderDock();
        if (panelHadFocus) this.#focusActiveTabOrChooser();
    }

    /** Restore focus to the visible panel navigation after a result is closed. @return {void} */
    #focusActiveTabOrChooser() {
        const target = !this.expandButton.hidden ? this.expandButton : !this.toolActions.hidden ? this.homeHeading : this.mapToolsButton;
        target.focus();
    }

    /**
     * Update closed-tool state without synchronizing the native surface.
     *
     * This permits the two mutually exclusive series presentations to exchange
     * one dock position without briefly closing the shared popover.
     *
     * @param {string} name Stable presentation name from this controller's tool set.
     * @return {void}
     */
    #closeToolState(name) {
        const tool = this.#tool(name);
        tool.panel.hidden = true;
        this.#history = this.#history.filter(visit => visit.name !== name &&
            !(name === "histogram" && visit.name === "histogram-placement") &&
            !(name === "feature" && ["feature-details", "feature-summary"].includes(visit.name)));
        this.activationOrder = this.activationOrder.filter(
            (candidate) => candidate !== name
        );
        if (this.activeTool !== name) return;
        this.activeTool = this.fromFeatures && !this.feature.hidden ? "feature" : this.#fallbackToolName();
        this.fromFeatures = false;
    }

    /**
     * Activate one open tool and expand the dock without changing peer state.
     *
     * @param {string} name Stable presentation name from this controller's tool set.
     * @return {void}
     */
    #activateTool(name) {
        const tool = this.#tool(name);
        if (tool.panel.hidden) return;
        // Late results can update their retained panels without taking over the map.
        if (this.#heatMapOpen) {
            this.#renderDock();
            return;
        }
        this.onToolRequest(name);
        this.#leaveFor(name);
        const focusFromPage = this.activeTool !== name && this.root.contains(this.document.activeElement);
        if (this.#returningTo) this.fromFeatures = this.#returningTo.fromFeatures;
        else if (this.activeTool !== name) {
            this.fromFeatures = ["feature", "feature-details", "feature-summary"].includes(this.activeTool) &&
                ["time-series", "feature-profile", "histogram", "models"].includes(name);
        }
        this.activeTool = name;
        const result = this.clickResults.find(entry => entry.name === name);
        if (result) result.unread = false;
        this.activationOrder = this.activationOrder.filter(
            (candidate) => candidate !== name
        );
        this.activationOrder.push(name);
        if (!this.#returningTo) this.minimized = false;
        this.#renderDock();
        if (focusFromPage && !this.#returningTo) this.#focusPageTitle();
    }

    /** List the workspace inspector independently of the dock's active tool and Back history.
     * @param {string|null} title Inspected subject, or null after the visit closes.
     * @return {void}
     */
    setDetailsTitle(title) {
        this.detailsTab.hidden = this.detailsTab.parentElement.hidden = title === null;
        this.detailsTab.textContent = title ?? "Details";
        this.#renderDock();
    }

    /** Enlarge the current tool without replacing the underlying map or adding a visit.
     * @param {boolean} expanded Whether to cover the geographic view.
     * @return {void}
     */
    setDetail(expanded) {
        if (!this.expandView) return;
        if (expanded) this.onToolRequest(this.activeTool);
        this.root.dataset.detail = String(expanded);
        this.expandView.setAttribute("aria-pressed", String(expanded));
        this.expandView.title = expanded ? "Return to map" : "Expand inspection";
        this.expandView.setAttribute("aria-label", this.expandView.title);
    }

    /**
     * Resolve one controller-owned presentation descriptor.
     *
     * @param {string} name Stable presentation name.
     * @return {{name:string,label:string,context:MapInspectionToolContext|null,page?:MapToolPage,panel:HTMLElement,dockHeading?:HTMLElement,tab:HTMLButtonElement,raster?:boolean,resultTab?:boolean}}
     * Tool descriptor.
     * @throws {RangeError} When the controller receives an unknown tool name.
     */
    #tool(name) {
        const tool = this.tools.find((candidate) => candidate.name === name);
        if (tool === undefined) {
            throw new RangeError(`Unknown map inspection tool: ${name}`);
        }
        return tool;
    }

    /**
     * Validate a result count at the presentation boundary.
     *
     * @param {number} count Candidate non-negative integer count.
     * @return {void}
     * @throws {TypeError} When count is not a non-negative integer.
     */
    #validateCount(count) {
        if (!Number.isInteger(count) || count < 0) {
            throw new TypeError(
                "Map inspection result count must be a non-negative integer."
            );
        }
    }

    /**
     * Set the visible and accessible label for one dock tool.
     *
     * @param {string} name Stable presentation name.
     * @param {string} label Visible retained-tab label; raster navigation keeps its stable caption.
     * @param {string} [title=""] Full hover label, also the accessible name for compact layer-editor tabs.
     * @return {void}
     */
    #setToolLabel(name, label, title = "") {
        const { tab, raster } = this.#tool(name);
        if (!raster) tab.textContent = label;
        tab.title = title;
        if (name === "filter") tab.setAttribute("aria-label", title || label);
    }

    /**
     * Restore one dock tool's stable base label and clear its retained context.
     *
     * @param {string} name Stable presentation name.
     * @return {void}
     */
    #resetToolLabel(name) {
        const tool = this.#tool(name);
        tool.context = null;
        this.#setToolLabel(name, tool.label);
    }

    /**
     * Apply one analysis-owned identity without exposing analysis data here.
     *
     * @param {string} name Stable presentation name.
     * @param {{label:string,title:string}|null} identity Presentation identity.
     * @return {void}
     * @throws {TypeError} When a supplied label or title is empty or not a string.
     */
    #setToolIdentity(name, identity) {
        if (identity === null) {
            this.#resetToolLabel(name);
            this.#renderDock();
            return;
        }
        if (
            typeof identity !== "object" ||
            typeof identity.label !== "string" ||
            identity.label.trim().length === 0 ||
            typeof identity.title !== "string" ||
            identity.title.trim().length === 0
        ) {
            throw new TypeError(
                "Map tool identity requires non-empty label and title strings."
            );
        }
        this.#setToolLabel(name, identity.label, identity.title);
        this.setToolContext(name, {
            source: identity.title,
            scope: name === "time-series" ? "Selected features" : "Selected feature",
        });
    }

    /**
     * Return all tools whose retained presentation is open.
     *
     * @return {Array<{name:string,panel:HTMLElement,tab:HTMLButtonElement}>}
     * Open tool descriptors in stable dock order.
     */
    #openTools() {
        return this.tools.filter(({ panel }) => !panel.hidden);
    }

    /**
     * Choose the most recently activated tool that remains open.
     *
     * @return {string} Latest explicitly visited open tool, or the task directory.
     */
    #fallbackToolName() {
        const openNames = new Set(this.#openTools().map(({ name }) => name));
        return this.activationOrder.findLast((name) => openNames.has(name)) ??
            "home";
    }

    /** Report the foreground tool, or null while the dock is hidden or minimized.
     * @param {(tool:string|null)=>void} listener Receives the current state and subsequent changes.
     * @param {Object} [options] Choose which changes affect the subscriber.
     * @param {boolean} [options.includeHidden=false] Keep links to the selected tool until it changes or is minimized.
     * @return {function():void} Unsubscribe callback.
     */
    subscribeActiveTool(listener, {includeHidden = false} = {}) {
        this.syncVisibility();
        const listeners = includeHidden ? this.selectionListeners : this.activityListeners;
        listeners.add(listener);
        listener(includeHidden ? this.reportedSelection : this.reportedVisibleTool);
        return () => listeners.delete(listener);
    }

    /** Publish CSS visibility changes before a layer command can act on a hidden tool.
     * The dock's resize observer handles layout changes between commands.
     * @return {string|null} The currently visible tool, or null while hidden or minimized.
     */
    syncVisibility() {
        const visible = this.reportedSelection && this.root.getBoundingClientRect().width > 0
            ? this.reportedSelection : null;
        if (visible === this.reportedVisibleTool) return visible;
        this.reportedVisibleTool = visible;
        this.mapToolsButton.setAttribute("aria-expanded", String(this.#directoryVisible));
        this.#setClickResultActivity(false);
        this.#clearToolAttention();
        for (const listener of this.activityListeners) listener(visible);
        return visible;
    }

    /** Make a linked plot visible without switching tools, changing the sample or moving focus.
     * @return {void}
     */
    revealSelectedTool() {
        if (!this.reportedSelection || this.syncVisibility()) return;
        this.onToolRequest(this.activeTool);
        this.syncVisibility();
    }

    /**
     * Present the directory or one task page, its folded title and the retained results on home.
     * Passive results update labels without moving keyboard focus or changing the chosen foreground tool.
     * Feature context follows the displayed inspection, including when it predates the latest click.
     *
     * @return {void}
     */
    #renderDock() {
        if (this.minimized || this.activeTool !== this.reportedSelection) this.setDetail(false);
        const home = this.activeTool === "home" || this.activeTool === "pan";
        this.refreshBackButton();
        this.panels.hidden = this.minimized || home;
        this.toolActions.hidden = this.minimized || !home;
        this.mapToolsButton.hidden = this.findTool.hidden = this.#heatMapOpen;
        if (!home && this.findTool.value) {
            this.findTool.value = "";
            this.filterCommands();
        }
        this.heatMapExitHint.hidden = !this.#heatMapOpen;
        this.homeHeading.hidden = !home;
        this.parentButton.hidden = !this.fromFeatures || this.feature.hidden;
        for (const [name, panel] of this.taskPages) panel.hidden = this.minimized || name !== this.activeTool;
        this.root.setAttribute("data-minimized", String(this.minimized));
        this.root.setAttribute("data-active-tool", this.activeTool ?? "");
        const tool = this.tools.find(entry => entry.name === this.activeTool);
        const page = home ? this.toolActions : this.taskPages.get(this.activeTool) ?? tool?.panel;
        const heading = page?.querySelector(".sampler-heading");
        if (heading && this.panShortcut.parentElement !== heading) heading.append(this.panShortcut);
        const panelLabel = home ? "Choose a tool" : tool?.label || this.taskPages.get(this.activeTool)?.querySelector?.("h2")?.textContent || "Map tools";
        this.root.setAttribute("aria-label", panelLabel);
        this.foldedToolName.textContent = panelLabel;
        this.expandButton.title = home ? "Show tools" : `Show tools · ${panelLabel}`;
        this.collapseButton.setAttribute("aria-expanded", String(!this.minimized));
        this.expandButton.setAttribute("aria-expanded", String(!this.minimized));
        const featureResult = this.clickResults.find(entry => entry.name === "feature");
        const position = featureResult.snapshot && "position" in featureResult.snapshot
            ? featureResult.snapshot.position : this.clickPosition;
        const featureClickLabel = position ? `Point · ${position.lat.toFixed(4)}, ${position.lng.toFixed(4)}` : "Selected features";
        const context = tool?.context ?? (this.activeTool === "feature"
            ? { source: "", scope: featureClickLabel }
            : { source: "", scope: "" });
        this.dockContext.textContent = [context.source, context.scope].filter(Boolean).join(" · ");
        const expandWasFocused = this.document.activeElement === this.expandButton;
        this.toolbar.hidden = this.minimized || this.#heatMapOpen;
        this.expandButton.hidden = home || !this.minimized || this.#heatMapOpen;
        if (!this.minimized && expandWasFocused) this.collapseButton.focus();
        let count = this.detailsTab.hidden ? 0 : 1;
        for (const { name, panel, tab, context, detail, badge, page, switchTarget } of this.tools) {
            const active = !panel.hidden && this.activeTool === name;
            panel.setAttribute("data-map-inspection-active", String(active));
            panel.setAttribute("aria-hidden", String(!active || this.minimized));
            if (!tab) continue;
            const listed = !panel.hidden && (!page || Boolean(switchTarget));
            if (listed) count++;
            tab.hidden = tab.parentElement.hidden = !listed;
            if (badge) badge.hidden = !listed;
            if (active && (!page || page.key === switchTarget?.key)) tab.setAttribute("aria-current", "page");
            else tab.removeAttribute("aria-current");
            if (page) {
                tab.textContent = switchTarget?.label ?? page.label;
                panel.removeAttribute("aria-labelledby");
                panel.setAttribute("aria-label", page.label);
            } else panel.setAttribute("aria-labelledby", tab.id);
            detail.textContent = switchTarget?.detail ?? ([context?.source, context?.scope].filter(Boolean).join(" · ") ||
                (name === "feature" ? featureClickLabel : ""));
            detail.hidden = !detail.textContent;
        }
        const selected = this.minimized ? null : this.activeTool;
        this.#renderResultNavigation();
        this.retainedTasks.hidden = this.#heatMapOpen || count === 0;
        this.panelCount.textContent = String(count);
        this.panelButton.setAttribute("aria-label", `Open views (${count})`);
        const changed = selected !== this.reportedSelection;
        if (!count || this.minimized || changed) this.#showPanelList(false);
        this.reportedSelection = selected;
        this.syncVisibility();
        if (changed) for (const listener of this.selectionListeners) listener(selected);
        this.#reportLayoutChange();
    }

    /** Position panels below the toolbar and report its height with panel states.
     * The composition root forwards these dimensions and states to the app layout
     * owner so other shell controls can remain clear of the toolbar.
     * @return {void}
     */
    #reportLayoutChange() {
        const toolbarHeight = Math.ceil(this.toolbar.getBoundingClientRect().height);
        const toolbarHeightValue = `${toolbarHeight}px`;
        if (this.root.style.getPropertyValue("--map-tools-height") !== toolbarHeightValue) {
            this.root.style.setProperty("--map-tools-height", toolbarHeightValue);
        }
        const expanded = this.isOpen && !this.minimized && this.activeTool !== null;
        const layout = {
            open: this.isOpen,
            expanded,
            wide: this.activeTool === "time-series" || this.activeTool === "feature-profile",
            tall: this.activeTool === "histogram",
            toolbarHeight,
        };
        const previous = this.reportedLayout;
        if (previous && previous.open === layout.open &&
            previous.expanded === layout.expanded && previous.wide === layout.wide &&
            previous.tall === layout.tall && previous.toolbarHeight === layout.toolbarHeight) return;
        this.reportedLayout = layout;
        this.onLayoutChange({ ...layout });
    }

    /** Release presentation listeners without changing retained analysis state. @return {void} */
    destroy() {
        this.expandView?.removeEventListener("click", this.toggleDetail);
        this.searchRevision++;
        this.dataToolResult.removeEventListener("click", this.openMatches);
        this.findTool.removeEventListener("focus", this.onSearchFocus);
        this.findTool.removeEventListener("input", this.filterCommands);
        this.#clearToolAttention();
        this.backButton.removeEventListener("click", this.onBack);
        this.#history = [];
        this.#mapModes = null;
        this.mapToolsButton.removeEventListener("click", this.onHome);
        this.parentButton.removeEventListener("click", this.onParent);
        for (const command of this.pageCommands.keys()) command.removeEventListener("click", this.onPageCommand);
        this.dockObserver?.disconnect();
        for (const {button} of this.clickResults) button.removeEventListener("click", this.onSummaryClick);
        this.hasClick = false;
        this.closeButton.removeEventListener("click", this.onClose);
        this.openSettingsButton.removeEventListener("click", this.onOpenSettings);
        this.openFeaturesButton.removeEventListener("click", this.onOpenFeatures);
        this.closeSettingsButton.removeEventListener("click", this.onCloseSettings);
        this.collapseButton.removeEventListener("click", this.onTogglePanel);
        this.expandButton.removeEventListener("click", this.onTogglePanel);
        for (const { tab } of this.panelTools.filter(tool => !tool.resultTab)) {
            tab.removeEventListener("click", this.onTabClick);
        }
        this.document.removeEventListener("keydown", this.onKeydown);
        this.histogram.hidden = true;
        this.settingsPanel.hidden = true;
        this.filter.hidden = true;
        this.annotations.hidden = true;
        this.rasterSeries.hidden = true;
        this.feature.hidden = true;
        this.vectorTimeSeries.hidden = true;
        this.vectorFeatureProfile.hidden = true;
        for (const { name } of this.panelTools) this.#resetToolLabel(name);
        this.activeTool = null;
        this.activationOrder = [];
        this.minimized = false;
        this.isOpen = false;
        this.root.hidePopover();
        this.#renderDock();
        this.panelButton.removeEventListener("click", this.onTogglePanels);
        this.tabList.removeEventListener("click", this.onPanelAction);
        this.document.removeEventListener("keydown", this.onPanelEscape, true);
        this.document.removeEventListener("pointerdown", this.onLeavePanels);
        this.document.removeEventListener("focusin", this.onLeavePanels);
        this.activityListeners.clear();
        this.selectionListeners.clear();
        this.#clickResultActivityListeners.clear();
    }
}

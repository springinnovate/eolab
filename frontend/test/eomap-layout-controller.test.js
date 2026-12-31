import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SavedMapViewLocalStorage } from "../src/saved-map-view/local-storage.js";

import {
    CONTROL_PANEL_TRANSITION_MILLISECONDS,
    EomapLayoutController,
} from "../src/eomap-layout-controller.js";

/** Minimal token-list contract used by the layout controller tests. */
class FakeClassList {
    /** Create a token list with optional initial class names. */
    constructor(...tokens) {
        this.tokens = new Set(tokens);
    }

    /**
     * Force one class token on or off.
     *
     * @param {string} token Class token.
     * @param {boolean} force Whether the class is present.
     * @return {void}
     */
    toggle(token, force) {
        if (force) {
            this.tokens.add(token);
        } else {
            this.tokens.delete(token);
        }
    }

    /**
     * Report whether one class token is present.
     *
     * @param {string} token Class token.
     * @return {boolean} Whether the token is present.
     */
    contains(token) {
        return this.tokens.has(token);
    }
}

/** Minimal focusable DOM element used by layout controller tests. */
class FakeLayoutElement extends EventTarget {
    /**
     * Create one element with mutable presentation state.
     *
     * @param {Object<string, string>} [attributes={}] Initial attributes.
     * @param {string[]} [classes=[]] Initial class tokens.
     * @param {string} [tagName="DIV"] Uppercase element tag name.
     */
    constructor(attributes = {}, classes = [], tagName = "DIV") {
        super();
        this.attributes = new Map(Object.entries(attributes));
        this.classList = new FakeClassList(...classes);
        this.descendants = new Set();
        this.hidden = false;
        this.inert = false;
        this.open = false;
        this.scrollTop = 0;
        this.textContent = "";
        this.focused = false;
        this.ownerDocument = null;
        this.tagName = tagName;
        const properties = new Map();
        this.style = {
            getPropertyValue: name => properties.get(name) ?? "",
            setProperty: (name, value) => properties.set(name, value),
        };
    }

    /**
     * Return one stored attribute.
     *
     * @param {string} name Attribute name.
     * @return {string|null} Attribute value or null when absent.
     */
    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    /**
     * Store one attribute value.
     *
     * @param {string} name Attribute name.
     * @param {string} value Attribute value.
     * @return {void}
     */
    setAttribute(name, value) {
        this.attributes.set(name, value);
    }

    /**
     * Remove one stored attribute.
     *
     * @param {string} name Attribute name.
     * @return {void}
     */
    removeAttribute(name) {
        this.attributes.delete(name);
    }

    /** Mark this element as the document focus target. @return {void} */
    focus() {
        this.focused = true;
        if (this.ownerDocument !== null) {
            this.ownerDocument.activeElement = this;
        }
    }

    /**
     * Register one descendant for focus-ownership tests.
     *
     * @param {FakeLayoutElement} element Descendant element.
     * @return {void}
     */
    addDescendant(element) {
        this.descendants.add(element);
    }

    /** Dismiss the native menu during a workspace transition. @return {void} */
    hidePopover() { this.popoverOpen = false; }

    /** Find open popovers throughout this fixture subtree.
     * @param {string} selector Native open-popover selector used by the workspace.
     * @return {FakeLayoutElement[]} Open menus beneath this element.
     */
    querySelectorAll(selector) {
        assert.equal(selector, ":popover-open");
        return [...this.descendants].flatMap(child =>
            [...(child.popoverOpen ? [child] : []), ...child.querySelectorAll(selector)]);
    }

    /**
     * Report whether this element recursively contains a candidate.
     *
     * @param {FakeLayoutElement|null|undefined} element Candidate element.
     * @return {boolean} Whether this element contains the candidate.
     */
    contains(element) {
        if (element === this) {
            return true;
        }
        return [...this.descendants].some(
            (descendant) => descendant.contains(element)
        );
    }
}

/** Minimal queryable document and keyboard event target. */
class FakeLayoutDocument extends EventTarget {
    /**
     * Create a document backed by stable selector entries.
     *
     * @param {Map<string, FakeLayoutElement>} elements Selector entries.
     */
    constructor(elements) {
        super();
        this.elements = elements;
        this.activeElement = null;
        for (const element of elements.values()) {
            element.ownerDocument = this;
        }
    }

    /**
     * Resolve one registered layout element.
     *
     * @param {string} selector CSS selector.
     * @return {FakeLayoutElement|null} Registered element or null.
     */
    querySelector(selector) {
        return this.elements.get(selector) ?? null;
    }
}

/** Keyboard event with observable default prevention. */
class FakeKeyboardEvent extends Event {
    /**
     * Create one keyboard event.
     *
     * @param {string} key Keyboard key value.
     */
    constructor(key) {
        super("keydown", { cancelable: true });
        this.key = key;
    }
}

/**
 * Build the complete static layout contract and deterministic timer queue.
 *
 * @return {Object} Layout elements, document, scheduler, and timer queue.
 */
function createLayoutFixture() {
    const app = new FakeLayoutElement();
    const panel = new FakeLayoutElement();
    const collapsePanel = new FakeLayoutElement();
    const openPanel = new FakeLayoutElement();
    openPanel.hidden = true;
    const menu = new FakeLayoutElement();
    const workbench = new FakeLayoutElement();
    const footer = new FakeLayoutElement();
    const notice = new FakeLayoutElement();
    notice.hidden = true;
    const operationalRegion = new FakeLayoutElement();
    const operationalToggle = new FakeLayoutElement({
        "aria-expanded": "false",
        "aria-label": "System status",
    });
    operationalToggle.textContent = "System status";
    const operationalBody = new FakeLayoutElement({
        "aria-hidden": "true",
    });
    operationalBody.hidden = true;
    operationalRegion.addDescendant(operationalBody);

    const catalogTab = new FakeLayoutElement({ "aria-expanded": "false" });
    const closeCatalog = new FakeLayoutElement();
    const sourceMenu = new FakeLayoutElement();
    const catalogRegion = new FakeLayoutElement();
    const catalogContent = new FakeLayoutElement();
    catalogRegion.addDescendant(catalogContent);
    const layersHeading = new FakeLayoutElement();
    const renderingRegion = new FakeLayoutElement();
    const renderingContent = new FakeLayoutElement();
    renderingRegion.addDescendant(renderingContent);
    catalogRegion.hidden = true;

    for (const child of [catalogTab, closeCatalog, sourceMenu, catalogRegion, layersHeading, renderingRegion]) workbench.addDescendant(child);
    footer.addDescendant(operationalToggle);
    for (const child of [collapsePanel, operationalRegion, workbench, footer, notice]) panel.addDescendant(child);
    const elements = new Map([
        ["#map", new FakeLayoutElement()],
        ["#app", app],
        ["#workbench-commands", new FakeLayoutElement()],
        ["#control-panel", panel],
        ["#collapse-panel", collapsePanel],
        ["#open-panel", openPanel],
        ["#open-map-layer-actions", new FakeLayoutElement()],
        ["#map-layer-actions-menu", menu],
        ["#eomap-tools-workbench", workbench],
        [".panel-footer", footer],
        ["#workspace-lock-notice", notice],
        ["#eomap-operational-status-region", operationalRegion],
        ["#toggle-operational-status", operationalToggle],
        ["#eomap-operational-status-body", operationalBody],
        ["#toggle-catalog-workspace", catalogTab],
        ["#data-source-options", sourceMenu],
        ["#eomap-catalog-region", catalogRegion],
        ["#close-add-data", closeCatalog],
        ["#map-layers-heading", layersHeading],
        ["#eomap-map-layers-region", renderingRegion],
        ["#eomap-map-layers-body", renderingContent],
    ]);
    const timers = [];
    const document = new FakeLayoutDocument(elements);
    document.defaultView = new EventTarget();
    /** Let the fixture deliver a toolbar resize before the next paint. */
    document.defaultView.ResizeObserver = class {
        /** @param {(entries: {borderBoxSize: {blockSize: number}[]}[]) => void} notify Deliver a simulated measurement. */
        constructor(notify) { this.notify = notify; }
        /** Attach a simulated size change to the observed toolbar.
         * @param {FakeLayoutElement} commands Toolbar being observed.
         * @returns {void}
         */
        observe(commands) {
            this.commands = commands;
            /** @param {number} height New toolbar height in CSS pixels. @returns {void} */
            commands.resize = height => this.notify([{borderBoxSize: [{blockSize: height}]}]);
        }
        /** End observation when the layout closes. @returns {void} */
        disconnect() { delete this.commands.resize; }
    };
    return {
        app,
        catalogContent,
        catalogRegion,
        catalogTab,
        collapsePanel,
        document,
        openPanel,
        operationalBody,
        operationalRegion,
        operationalToggle,
        panel,
        renderingContent,
        renderingRegion,
        layersHeading,
        schedule(callback, delay) {
            timers.push({ callback, delay });
        },
        timers,
    };
}

for (const kind of ["uploaded raster", "generated vector"]) {
    test(`restoring ${kind} retains the visitor's collapsed Map contents`, async () => {
        const fixture = createLayoutFixture();
        const layout = new EomapLayoutController({documentContext: fixture.document,
            schedule: fixture.schedule, invalidateMapSize() {},
            initialState: {catalog: false, mapContents: false}});
        const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
        const functions = ["addUploadedRaster", "restoreSavedUpload", "restoreUploadedRaster", "addGeneratedVector"].map(name => {
            const start = source.indexOf(`    async function ${name}(`);
            return source.slice(start, source.indexOf("\n    /**", start));
        }).join("\n");
        const records = new Map();
        const dependencies = {
            onRenderingWorkspaceRequested: () => layout.showWorkspace("map-layers"),
            getRasterUpload: async id => ({id, name: "Restored raster"}),
            describeRasterSource: async () => ({bounds: [0, 0, 1, 1], version: "fixture",
                capabilities: {pixels: {supported: true}, statistics: {supported: true}}}),
            rasterVisualization: {showSource: async (_source, _lifecycle, presentation) => {
                const record = {entry: {key: presentation.key}};
                records.set(presentation.key, record);
                return record;
            }},
            visitorAvailability: {rasterUploads: false}, mapLayerStackView: {announceStatus() {}},
            vectorMapLayerAdapter: {publish: async () => ({}), added() {}},
            mapLayerController: {
                addLocal: presentation => { const record = {entry: presentation}; records.set(presentation.key, record); return record; },
                getRecord: key => records.get(key), setVisible() {}, reorder() {}, snapshots: () => [...records.values()],
            },
        };
        const addStart = source.indexOf("addToMap: async upload =>");
        const addAction = source.slice(addStart, source.indexOf("\n        },", addStart) + "\n        }".length);
        const {restoreUpload, restoreRaster, addVector, addUpload} = new Function(...Object.keys(dependencies),
            "getUploadedLayerKeys", `${functions}\n` +
            `return {restoreUpload: restoreSavedUpload, restoreRaster: restoreUploadedRaster, addVector: addGeneratedVector,
                addUpload: ({${addAction}}).addToMap};`)(...Object.values(dependencies), () => []);
        assert.equal(fixture.panel.inert, true);
        if (kind === "uploaded raster") {
            assert.ok(await restoreUpload({uploadId: "upload", style: {kind: "raster"}}, () => true));
        } else {
            assert.ok(await addVector({}, {}, {key: "result", visible: true, isCurrent: () => true}));
        }
        assert.equal(records.size, 1, "The source still restores while the panel is closed");
        assert.equal(fixture.panel.inert, true);
        if (kind === "uploaded raster") {
            layout.showWorkspace("catalog");
            await addUpload({id: "another-upload", kind: "raster"});
            assert.equal(fixture.catalogRegion.hidden, false, "adding a stored upload keeps Add data visible");
            await restoreRaster({key: "undo", label: "Restored raster", index: 0,
                local: {uploadId: "upload", appearance: {kind: "raster"}}}, () => true);
            assert.equal(fixture.catalogRegion.hidden, false, "Undo from Add data keeps the chosen source visible");
            assert.equal(fixture.renderingRegion.hidden, false);
        }
        layout.destroy();
    });
}

test("panel activity sources release independently and disconnect with the layout", () => {
    const fixture = createLayoutFixture();
    const layout = new EomapLayoutController({
        documentContext: fixture.document, schedule: fixture.schedule, invalidateMapSize() {},
    });
    const listeners = [];
    let disconnections = 0;
    /** Replay an active source and retain its listener to test late delivery after teardown.
     * @param {(active:boolean)=>void} listener Workspace activity listener.
     * @return {()=>void} Record disconnection.
     */
    function subscribe(listener) {
        listeners.push(listener);
        listener(true);
        return () => { disconnections++; };
    }
    const first = layout.registerPanelActivitySource(fixture.panel, subscribe);
    layout.registerPanelActivitySource(fixture.panel, subscribe);
    layout.registerPanelActivitySource(fixture.openPanel, subscribe);
    assert.equal(fixture.panel.classList.contains("is-panel-active"), true);
    assert.equal(fixture.openPanel.classList.contains("is-panel-active"), true);
    first();
    first();
    assert.equal(fixture.panel.classList.contains("is-panel-active"), true);
    listeners[1](false);
    listeners[0](true);
    assert.equal(fixture.panel.classList.contains("is-panel-active"), false);
    assert.equal(fixture.openPanel.classList.contains("is-panel-active"), true);
    assert.equal(fixture.app.getAttribute("data-panels-active"), "false");
    layout.destroy();
    listeners[2](true);
    assert.equal(disconnections, 3);
    assert.equal(fixture.openPanel.classList.contains("is-panel-active"), false);
});

test("opening operational details keeps the selected left destination through collapse and reopen", () => {
    const fixture = createLayoutFixture();
    const layout = new EomapLayoutController({
        documentContext: fixture.document, schedule: fixture.schedule,
        invalidateMapSize() {},
    });
    fixture.catalogTab.focus();
    fixture.catalogTab.dispatchEvent(new Event("click"));
    fixture.operationalToggle.dispatchEvent(new Event("click"));
    assert.equal(fixture.operationalBody.hidden, false);
    assert.ok(fixture.document.activeElement === fixture.catalogTab);
    assert.equal(fixture.catalogTab.getAttribute("aria-expanded"), "true");
    assert.equal(fixture.renderingRegion.hidden, false, "Map layers stays visible beside Add data");
    layout.setControlPanelCollapsed(true);
    assert.equal(fixture.app.classList.contains("is-control-panel-collapsed"), true);
    layout.setControlPanelCollapsed(false);
    assert.equal(fixture.catalogTab.getAttribute("aria-expanded"), "true");
    assert.equal(fixture.layersHeading.hidden, false);
    layout.destroy();
});

test("shared viewer omits catalog and status while retaining layer and sidebar controls", () => {
    const fixture = createLayoutFixture();
    const layout = new EomapLayoutController({
        documentContext: fixture.document, schedule: fixture.schedule,
        invalidateMapSize() {}, allowAddData: false, allowOperationalStatus: false,
        workspaceStorage: new SavedMapViewLocalStorage({
            getItem: () => '{"catalogOpen":true,"mapLayersOpen":true}',
        }),
    });
    layout.showWorkspace("catalog");
    fixture.catalogTab.dispatchEvent(new Event("click"));
    fixture.operationalToggle.dispatchEvent(new Event("click"));
    assert.equal(fixture.catalogTab.hidden, true);
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.operationalRegion.hidden, true);
    assert.equal(fixture.operationalToggle.hidden, true);
    layout.showWorkspace("map-layers");
    assert.equal(fixture.renderingRegion.hidden, false);
    layout.setControlPanelCollapsed(true);
    assert.equal(fixture.openPanel.hidden, false);
    assert.equal(fixture.openPanel.getAttribute("aria-label"), "Show map panel");
    assert.equal(fixture.collapsePanel.getAttribute("aria-label"), "Hide panel");
    layout.setControlPanelCollapsed(false);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.catalogRegion.hidden, true);
});

test("unavailable workspaces reject remembered state, clicks and composition requests", () => {
    for (const allowAddData of [false, true]) {
        for (const allowMapContents of [false, true]) {
            const fixture = createLayoutFixture();
            const layout = new EomapLayoutController({
                documentContext: fixture.document, schedule: fixture.schedule,
                invalidateMapSize() {}, allowAddData, allowMapContents, allowOperationalStatus: false,
                workspaceStorage: new SavedMapViewLocalStorage({
                    getItem: () => '{"catalogOpen":true,"mapLayersOpen":true}',
                }),
            });
            layout.setControlPanelCollapsed(true);
            for (const [name, allowed, toggle, region] of [
                ["catalog", allowAddData, fixture.catalogTab, fixture.catalogRegion],
                ["map-layers", allowMapContents, fixture.layersHeading, fixture.renderingRegion],
            ]) {
                layout.showWorkspace(name, true);
                assert.equal(toggle.hidden, !allowed);
                assert.equal(region.hidden, !allowed);
                if (!allowed) {
                    toggle.dispatchEvent(new Event("click"));
                    assert.equal(region.hidden, true);
                    assert.notEqual(fixture.document.activeElement, toggle);
                }
            }
            if (!allowAddData && !allowMapContents) {
                layout.setControlPanelCollapsed(false);
                fixture.openPanel.dispatchEvent(new Event("click"));
                assert.equal(fixture.panel.hidden, true);
                assert.equal(fixture.panel.inert, true);
                assert.equal(fixture.openPanel.hidden, true);
            }
            layout.destroy();
        }
    }
});

test("published initial disclosures override storage and available collapsed panels can reopen", () => {
    for (const catalog of [false, true]) {
        for (const mapContents of [false, true]) {
            const fixture = createLayoutFixture();
            let reads = 0;
            const layout = new EomapLayoutController({
                documentContext: fixture.document, schedule: fixture.schedule, invalidateMapSize() {},
                initialState: { catalog, mapContents },
                workspaceStorage: { read() { reads++; return '{"catalogOpen":true,"mapLayersOpen":true}'; }, write() {} },
            });
            assert.equal(reads, 0);
            assert.equal(fixture.panel.inert, !catalog && !mapContents);
            assert.equal(fixture.catalogRegion.hidden, !catalog);
            assert.equal(fixture.renderingRegion.hidden, false);
            layout.showWorkspace("catalog", true);
            layout.showWorkspace("map-layers", true);
            assert.equal(fixture.catalogRegion.hidden, false);
            assert.equal(fixture.renderingRegion.hidden, false);
            assert.equal(fixture.document.activeElement, fixture.layersHeading);
            layout.destroy();
        }
    }
});

test("changing map options keeps an available destination and moves focus out of a disabled one", () => {
    const fixture = createLayoutFixture();
    const layout = new EomapLayoutController({
        documentContext: fixture.document, schedule: fixture.schedule, invalidateMapSize() {},
        initialState: { catalog: true, mapContents: true },
    });
    layout.showWorkspace("catalog");
    fixture.document.activeElement = fixture.catalogContent;
    layout.setWorkspaceOptions({ allowAddData: false, allowMapContents: true });
    assert.equal(fixture.document.activeElement, fixture.layersHeading);
    assert.equal(fixture.catalogRegion.hidden, true);
    layout.setControlPanelCollapsed(true);
    const menuOpener = fixture.document.querySelector("#open-map-layer-actions");
    assert.equal(menuOpener.hidden, false);
    layout.setWorkspaceOptions({ allowAddData: false, allowMapContents: true,
        initialState: { catalog: false, mapContents: true } });
    assert.equal(menuOpener.hidden, true);
    assert.equal(fixture.document.activeElement, fixture.collapsePanel,
        "reapplying a map layout moves focus away from its now-hidden reopen button");
    layout.setControlPanelCollapsed(true);
    layout.setWorkspaceOptions({ allowAddData: false, allowMapContents: false });
    assert.equal(menuOpener.hidden, true);
    assert.equal(fixture.document.activeElement, fixture.document.querySelector("#map"));
    layout.setWorkspaceOptions({ allowAddData: true, allowMapContents: false,
        initialState: { catalog: true, mapContents: true } });
    assert.equal(fixture.panel.hidden, false);
    assert.equal(fixture.panel.inert, false);
    assert.equal(fixture.catalogRegion.hidden, false);
    assert.equal(fixture.renderingRegion.hidden, true);
    assert.equal(fixture.openPanel.getAttribute("aria-label"), "Show map panel");
    fixture.catalogTab.focus();
    layout.setWorkspaceOptions({ allowAddData: true, allowMapContents: true });
    assert.equal(fixture.renderingRegion.hidden, false, "enabling layers shows both columns");
    assert.equal(fixture.catalogRegion.hidden, false);
    assert.equal(fixture.document.activeElement, fixture.catalogTab, "enabling a peer does not steal focus");
    assert.ok(fixture.timers.every(timer => timer.delay === CONTROL_PANEL_TRANSITION_MILLISECONDS));
    layout.destroy();
});

test("inspection layout changes only the changed shell attributes without scheduling resize work", () => {
    const fixture = createLayoutFixture();
    const layout = new EomapLayoutController({
        documentContext: fixture.document, schedule: fixture.schedule,
        invalidateMapSize() {},
    });
    const writes = [];
    const setAttribute = fixture.app.setAttribute.bind(fixture.app);
    fixture.app.setAttribute = (name, value) => { writes.push([name, value]); setAttribute(name, value); };
    const heights = [];
    const setProperty = fixture.app.style.setProperty;
    fixture.app.style.setProperty = (name, value) => { heights.push([name, value]); setProperty(name, value); };
    const state = { open: true, expanded: true, wide: false, tall: true, toolbarHeight: 48 };
    layout.setInspectionLayout(state);
    assert.deepEqual(writes, [
        ["data-inspection-open", "true"], ["data-inspection-expanded", "true"],
        ["data-inspection-wide", "false"], ["data-inspection-tall", "true"],
    ]);
    writes.length = 0;
    for (let i = 0; i < 25; i++) layout.setInspectionLayout({ ...state });
    assert.deepEqual(writes, []);
    layout.setInspectionLayout({ ...state, expanded: false });
    assert.deepEqual(writes, [["data-inspection-expanded", "false"]]);
    assert.deepEqual(heights, [["--map-tools-height", "48px"]]);
    writes.length = 0;
    layout.setInspectionLayout({ ...state, expanded: false, toolbarHeight: 72 });
    assert.deepEqual(writes, []);
    assert.deepEqual(heights, [["--map-tools-height", "48px"], ["--map-tools-height", "72px"]]);
    assert.equal(fixture.app.style.getPropertyValue("--map-tools-height"), "72px");
    assert.equal(fixture.app.getAttribute("data-inspection-open"), "true");
    assert.deepEqual(fixture.timers, [], "the existing map ResizeObserver owns actual viewport resizing");
    layout.destroy();
});

test("Map layers stays visible when Add data opens and closes", () => {
    const fixture = createLayoutFixture();
    const visits = [];
    const controller = new EomapLayoutController({documentContext: fixture.document,
        onCatalogChange: open => visits.push(open),
        invalidateMapSize() {}, schedule: fixture.schedule});
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.renderingRegion.getAttribute("aria-hidden"), "false");
    assert.equal(fixture.layersHeading.hidden, false);
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.catalogTab.getAttribute("aria-expanded"), "false");
    assert.equal(fixture.app.classList.contains("is-expanded-map-layers-workspace"), true);
    fixture.catalogTab.dispatchEvent(new Event("click"));
    assert.equal(fixture.layersHeading.hidden, false);
    assert.equal(fixture.catalogTab.hidden, false);
    assert.equal(fixture.catalogRegion.hidden, false);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.app.classList.contains("is-browsing-catalog"), true);
    controller.setLayerInspection(true);
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.catalogTab.getAttribute("aria-expanded"), "false");
    assert.equal(fixture.renderingRegion.hidden, false);
    controller.setLayerInspection(false);
    assert.equal(fixture.catalogRegion.hidden, false);
    controller.showTools();
    assert.equal(fixture.app.classList.contains("is-browsing-catalog"), false);
    assert.equal(fixture.catalogRegion.hidden, false);
    const retained = fixture.catalogRegion;
    controller.showTools("raster-series");
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);
    fixture.catalogTab.dispatchEvent(new Event("click"));
    assert.equal(fixture.catalogRegion, retained);
    assert.equal(fixture.catalogRegion.hidden, false);
    const close = fixture.document.querySelector("#close-add-data");
    assert.equal(close.hidden, false);
    close.focus();
    close.dispatchEvent(new Event("click"));
    assert.equal(close.hidden, true);
    assert.deepEqual(visits, [true, true, false]);
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.document.activeElement, fixture.catalogTab);
    controller.destroy();
});

test("Add data visibility persists independently of the permanent layer list", () => {
    for (const [catalogOpen, mapLayersOpen, collapsed] of [
        [false, false, true], [false, true, false],
        [true, false, false], [true, true, false],
    ]) {
        let saved = JSON.stringify({catalogOpen, mapLayersOpen});
        let panelVisible;
        const storage = {read: () => saved, write: value => { saved = value; }};
        const fixture = createLayoutFixture();
        const controller = new EomapLayoutController({documentContext: fixture.document,
            invalidateMapSize() {}, schedule: fixture.schedule, workspaceStorage: storage,
            onPanelVisibility: visible => { panelVisible = visible; }});
        assert.equal(saved, JSON.stringify({catalogOpen, mapLayersOpen}), "startup keeps the previous preference");
        assert.equal(fixture.panel.inert, collapsed);
        assert.equal(panelVisible, !collapsed);
        assert.equal(fixture.catalogRegion.hidden, !catalogOpen);
        assert.equal(fixture.renderingRegion.hidden, false);
        controller.showWorkspace("map-layers");
        fixture.catalogTab.dispatchEvent(new Event("click"));
        assert.equal(fixture.panel.inert, false);
        assert.equal(panelVisible, true);
        assert.equal(saved, JSON.stringify({catalogOpen: !catalogOpen, mapLayersOpen: true}));
        controller.destroy();
        const restored = createLayoutFixture();
        const reloaded = new EomapLayoutController({documentContext: restored.document,
            invalidateMapSize() {}, schedule: restored.schedule, workspaceStorage: storage});
        reloaded.notifyLayoutChange();
        assert.equal(restored.catalogRegion.hidden, catalogOpen);
        assert.equal(restored.renderingRegion.hidden, false);
        assert.equal(restored.document.activeElement, null);
        reloaded.destroy();
    }
});

test("missing, invalid, or unavailable panel storage preserves defaults", () => {
    for (const value of [null, "{", "null", "[]", "{}", '{"catalogOpen":false}',
        '{"catalogOpen":"false","mapLayersOpen":true}']) {
        const fixture = createLayoutFixture();
        const controller = new EomapLayoutController({
            documentContext: fixture.document, schedule: fixture.schedule,
            invalidateMapSize() {},
            workspaceStorage: new SavedMapViewLocalStorage({ getItem: () => value }),
        });
        assert.equal(fixture.catalogRegion.hidden, true);
        assert.equal(fixture.renderingRegion.hidden, false);
        controller.destroy();
    }
    const fixture = createLayoutFixture();
    const controller = new EomapLayoutController({
        documentContext: fixture.document, schedule: fixture.schedule,
        invalidateMapSize() {}, workspaceStorage: new SavedMapViewLocalStorage(null),
    });
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);
    controller.showWorkspace("map-layers");
    assert.equal(fixture.renderingRegion.hidden, false);
    controller.destroy();
});

test("toggling Add data preserves content and only changed allocations invalidate the map", () => {
    const fixture = createLayoutFixture();
    let invalidations = 0;
    const controller = new EomapLayoutController({documentContext: fixture.document,
        invalidateMapSize: () => invalidations++, schedule: fixture.schedule});
    fixture.renderingContent.scrollTop = 120;
    fixture.catalogRegion.scrollTop = 240;
    fixture.catalogTab.dispatchEvent(new Event("click"));
    controller.showWorkspace("catalog");
    assert.equal(fixture.catalogRegion.hidden, false);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.catalogRegion.scrollTop, 240);
    fixture.catalogTab.dispatchEvent(new Event("click"));
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.renderingContent.scrollTop, 120);
    assert.deepEqual(fixture.timers.map(timer => timer.delay),
        [CONTROL_PANEL_TRANSITION_MILLISECONDS, CONTROL_PANEL_TRANSITION_MILLISECONDS]);
    for (const timer of fixture.timers) timer.callback();
    assert.equal(invalidations, 2);
    controller.destroy();
});

test("explicit destination requests reopen the panel while retaining focus and scroll policy", () => {
    const fixture = createLayoutFixture();
    const controller = new EomapLayoutController({documentContext: fixture.document,
        invalidateMapSize() {}, schedule: fixture.schedule});
    controller.showWorkspace("catalog");
    fixture.collapsePanel.dispatchEvent(new Event("click"));
    fixture.renderingContent.scrollTop = 240;
    controller.showWorkspace("map-layers");
    assert.equal(fixture.panel.inert, false);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.catalogRegion.hidden, false);
    assert.equal(fixture.renderingContent.scrollTop, 240);
    assert.equal(fixture.layersHeading.focused, false);
    const count = fixture.timers.length;
    controller.showWorkspace("map-layers", true);
    assert.equal(fixture.document.activeElement, fixture.layersHeading);
    assert.equal(fixture.timers.length, count);
    assert.throws(() => controller.showWorkspace("statistics"), /Unknown EOMap workspace: statistics/);
    controller.destroy();
});

test("composition can notify a CSS-driven layout allocation change", () => {
    const fixture = createLayoutFixture();
    let invalidationCount = 0;
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize: () => invalidationCount += 1,
        schedule: fixture.schedule,
    });

    controller.notifyLayoutChange();

    assert.equal(fixture.timers.length, 1);
    assert.equal(
        fixture.timers[0].delay,
        CONTROL_PANEL_TRANSITION_MILLISECONDS
    );
    fixture.timers[0].callback();
    assert.equal(invalidationCount, 1);
    controller.destroy();
});

test("operational status disclosure owns hidden state, Escape, and focus", () => {
    const fixture = createLayoutFixture();
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize() {},
        schedule: fixture.schedule,
    });

    assert.equal(fixture.operationalBody.hidden, true);
    assert.equal(fixture.operationalToggle.textContent, "System status");
    assert.equal(fixture.operationalToggle.getAttribute("aria-label"), "System status");
    fixture.operationalToggle.dispatchEvent(new Event("click"));
    assert.equal(fixture.operationalBody.hidden, false);
    assert.equal(fixture.operationalBody.getAttribute("aria-hidden"), "false");
    assert.equal(fixture.operationalToggle.getAttribute("aria-expanded"), "true");
    assert.equal(fixture.operationalToggle.textContent, "System status");
    assert.equal(fixture.operationalToggle.getAttribute("aria-label"), "System status");
    assert.equal(
        fixture.operationalRegion.classList.contains("is-collapsed"),
        false
    );

    fixture.document.activeElement = fixture.operationalBody;
    const escapeEvent = new FakeKeyboardEvent("Escape");
    fixture.document.dispatchEvent(escapeEvent);
    assert.equal(escapeEvent.defaultPrevented, true);
    assert.equal(fixture.operationalBody.hidden, true);
    assert.equal(fixture.operationalToggle.focused, true);
    assert.equal(fixture.panel.classList.contains("is-collapsed"), false);
    assert.equal(fixture.timers.length, 2);
    controller.destroy();
});

test("Escape on the header Status button closes details before the sidebar", () => {
    const fixture = createLayoutFixture();
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize() {},
        schedule: fixture.schedule,
    });
    assert.equal(fixture.operationalRegion.contains(fixture.operationalToggle), false);
    fixture.operationalToggle.dispatchEvent(new Event("click"));
    fixture.operationalToggle.focus();
    const escapeEvent = new FakeKeyboardEvent("Escape");
    fixture.document.dispatchEvent(escapeEvent);

    assert.equal(escapeEvent.defaultPrevented, true);
    assert.equal(fixture.operationalBody.hidden, true);
    assert.equal(fixture.operationalToggle.getAttribute("aria-expanded"), "false");
    assert.equal(fixture.operationalToggle.getAttribute("aria-label"), "System status");
    assert.equal(fixture.document.activeElement, fixture.operationalToggle);
    assert.equal(fixture.panel.classList.contains("is-collapsed"), false);
    controller.destroy();
});

test("whole sidebar collapse preserves workspace state, inertness, and focus", () => {
    const fixture = createLayoutFixture();
    let invalidationCount = 0;
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize: () => invalidationCount += 1,
        schedule: fixture.schedule,
    });
    fixture.collapsePanel.dispatchEvent(new Event("click"));

    assert.equal(fixture.panel.classList.contains("is-collapsed"), true);
    assert.equal(fixture.panel.getAttribute("aria-hidden"), "true");
    assert.equal(fixture.panel.getAttribute("inert"), "");
    assert.equal(fixture.panel.inert, true);
    assert.equal(
        fixture.app.classList.contains("is-control-panel-collapsed"),
        true
    );
    assert.equal(fixture.openPanel.hidden, false);
    assert.equal(fixture.openPanel.getAttribute("aria-expanded"), "false");
    assert.equal(fixture.collapsePanel.getAttribute("aria-expanded"), "false");
    assert.equal(fixture.openPanel.focused, true);
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);

    fixture.openPanel.dispatchEvent(new Event("click"));
    assert.equal(fixture.panel.classList.contains("is-collapsed"), false);
    assert.equal(fixture.panel.getAttribute("aria-hidden"), "false");
    assert.equal(fixture.panel.getAttribute("inert"), null);
    assert.equal(fixture.panel.inert, false);
    assert.equal(fixture.openPanel.hidden, true);
    assert.equal(fixture.openPanel.getAttribute("aria-expanded"), "true");
    assert.equal(fixture.collapsePanel.getAttribute("aria-expanded"), "true");
    assert.equal(fixture.collapsePanel.focused, true);
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.timers.length, 2);
    for (const timer of fixture.timers) {
        timer.callback();
    }
    assert.equal(invalidationCount, 2);
    controller.destroy();
});

test("locking the data panel preserves its destination and blocks the compact layer menu through collapse and reopen", () => {
    const fixture = createLayoutFixture(), doc = fixture.document;
    const layout = new EomapLayoutController({documentContext: doc, schedule: fixture.schedule, invalidateMapSize() {}});
    const controls = ["#eomap-tools-workbench", "#eomap-operational-status-region", ".panel-footer", "#map-layer-actions-menu"]
        .map(selector => doc.querySelector(selector));
    const notice = doc.querySelector("#workspace-lock-notice"), shortcut = doc.querySelector("#open-map-layer-actions");
    layout.showWorkspace("catalog");
    const sourceMenu = doc.querySelector("#data-source-options");
    sourceMenu.popoverOpen = true;
    sourceMenu.focus();
    layout.setDataPanelLocked(true);
    assert.equal(notice.hidden, false);
    assert.ok(controls.every(element => element.inert));
    assert.equal(sourceMenu.popoverOpen, false);
    assert.equal(doc.activeElement, fixture.collapsePanel);
    layout.setControlPanelCollapsed(true);
    assert.equal(shortcut.hidden, true);
    layout.showWorkspace("map-layers", true);
    assert.equal(fixture.panel.inert, true);
    layout.setControlPanelCollapsed(false);
    assert.equal(fixture.panel.inert, false);
    assert.equal(fixture.catalogRegion.hidden, false);
    assert.ok(controls.every(element => element.inert));
    layout.setControlPanelCollapsed(true);
    layout.setDataPanelLocked(false);
    assert.equal(notice.hidden, true);
    assert.equal(shortcut.hidden, false);
    assert.ok(controls.every(element => !element.inert));
    assert.equal(fixture.panel.inert, true);
    layout.setControlPanelCollapsed(false);
    assert.equal(fixture.catalogRegion.hidden, false);
    layout.destroy();
});

test("Escape dismisses Add data before hiding Map layers", () => {
    const fixture = createLayoutFixture();
    const layout = new EomapLayoutController({
        documentContext: fixture.document, invalidateMapSize() {}, schedule: fixture.schedule,
    });
    layout.showWorkspace("catalog", true);
    fixture.document.dispatchEvent(new FakeKeyboardEvent("Escape"));
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.document.activeElement, fixture.catalogTab);
    assert.equal(fixture.panel.inert, false);
    layout.destroy();
});

test("Escape in Map layers alone hides the sidebar and focuses its opener", () => {
    const fixture = createLayoutFixture();
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize() {},
        schedule: fixture.schedule,
    });
    fixture.document.activeElement = fixture.renderingContent;
    const escapeEvent = new FakeKeyboardEvent("Escape");

    fixture.document.dispatchEvent(escapeEvent);

    assert.equal(escapeEvent.defaultPrevented, true);
    assert.equal(fixture.panel.classList.contains("is-collapsed"), true);
    assert.equal(fixture.document.activeElement, fixture.openPanel);
    assert.equal(fixture.layersHeading.hidden, false);
    assert.equal(fixture.catalogTab.getAttribute("aria-expanded"), "false");
    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.timers.length, 1);
    controller.destroy();
});

test("Escape preserves native input handling and ignores outside focus", () => {
    const fixture = createLayoutFixture();
    const rasterInput = new FakeLayoutElement({}, [], "INPUT");
    fixture.renderingRegion.addDescendant(rasterInput);
    rasterInput.ownerDocument = fixture.document;
    const outsideButton = new FakeLayoutElement({}, [], "BUTTON");
    outsideButton.ownerDocument = fixture.document;
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize() {},
        schedule: fixture.schedule,
    });

    fixture.document.activeElement = rasterInput;
    const inputEscape = new FakeKeyboardEvent("Escape");
    fixture.document.dispatchEvent(inputEscape);
    assert.equal(inputEscape.defaultPrevented, false);
    assert.equal(fixture.panel.classList.contains("is-collapsed"), false);

    fixture.document.activeElement = outsideButton;
    const outsideEscape = new FakeKeyboardEvent("Escape");
    fixture.document.dispatchEvent(outsideEscape);
    assert.equal(outsideEscape.defaultPrevented, false);
    assert.equal(fixture.panel.classList.contains("is-collapsed"), false);
    assert.equal(fixture.timers.length, 0);
    controller.destroy();
});

test("destroy detaches every workspace-layout listener", () => {
    const fixture = createLayoutFixture();
    const view = fixture.document.defaultView;
    let nextFrame = null;
    view.requestAnimationFrame = callback => { nextFrame = callback; return 1; };
    view.cancelAnimationFrame = id => { if (id === 1) nextFrame = null; };
    const controller = new EomapLayoutController({
        documentContext: fixture.document,
        invalidateMapSize() {},
        schedule: fixture.schedule,
    });
    const commands = fixture.document.querySelector("#workbench-commands");
    commands.resize(65.25);
    assert.equal(fixture.app.style.getPropertyValue("--command-height"), "",
        "Do not resize the observed panels during resize notification");
    nextFrame();
    nextFrame = null;
    assert.equal(fixture.app.style.getPropertyValue("--command-height"), "65.25px");
    commands.resize(43);
    controller.destroy();
    assert.equal(nextFrame, null);
    assert.equal(commands.resize, undefined);

    fixture.operationalToggle.dispatchEvent(new Event("click"));
    fixture.collapsePanel.dispatchEvent(new Event("click"));
    fixture.openPanel.dispatchEvent(new Event("click"));
    fixture.document.activeElement = fixture.catalogContent;
    fixture.document.dispatchEvent(new FakeKeyboardEvent("Escape"));

    assert.equal(fixture.catalogRegion.hidden, true);
    assert.equal(fixture.renderingRegion.hidden, false);
    assert.equal(fixture.operationalBody.hidden, true);
    assert.equal(fixture.panel.classList.contains("is-collapsed"), false);
    assert.equal(fixture.timers.length, 0);
});

test("layout controller rejects incomplete DOM and invalid dependencies", () => {
    assert.throws(
        () => new EomapLayoutController({
            documentContext: { querySelector: () => null },
            invalidateMapSize() {},
            schedule() {},
        }),
        /Required EOMap layout element is missing: #app/
    );
    assert.throws(
        () => new EomapLayoutController({ invalidateMapSize: null }),
        /Map-size invalidation must be callable/
    );
    assert.throws(
        () => new EomapLayoutController({
            invalidateMapSize() {},
            schedule: null,
        }),
        /Layout transition scheduling must be callable/
    );
});

test("layout controller retains a feature-neutral dependency boundary", () => {
    const controllerSource = readFileSync(
        new URL("../src/eomap-layout-controller.js", import.meta.url),
        "utf8"
    );
    const controllerImports = [
        ...controllerSource.matchAll(/from\s+["']([^"']+)["']/g),
    ];

    assert.equal(controllerImports.length, 0);
    assert.doesNotMatch(controllerSource, /querySelector\("#catalog-search"/);
    assert.doesNotMatch(controllerSource, /querySelector\("#raster-/);
    assert.doesNotMatch(controllerSource, /fetch\(|L\.|leafletMap/);
    assert.doesNotMatch(
        controllerSource,
        /append\(|appendChild\(|insertBefore\(|replaceChildren\(|matchMedia\(/
    );
    assert.doesNotMatch(
        controllerSource,
        /temporary-aoi|raster-viewer|vector\/sampling/
    );
});

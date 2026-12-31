import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const MARKUP = readFileSync(
    new URL("../index.html", import.meta.url),
    "utf8"
);
const STYLESHEET = readFileSync(
    new URL("../src/style.css", import.meta.url),
    "utf8"
);
const COMPOSITION_SOURCE = readFileSync(
    new URL("../src/main.js", import.meta.url),
    "utf8"
);
const CATALOG_ACTION_SOURCE = readFileSync(
    new URL("../src/catalog-map-actions.js", import.meta.url),
    "utf8"
);

/**
 * Find one stable ID's byte position in the application markup.
 *
 * @param {string} identifier Stable DOM identifier.
 * @return {number} Zero-based byte position.
 * @throws {Error} If the identifier is absent.
 */
function requireMarkupPosition(identifier) {
    const position = MARKUP.indexOf(`id="${identifier}"`);
    if (position < 0) {
        throw new Error(`Required markup ID is missing: ${identifier}`);
    }
    return position;
}

/**
 * Count exact occurrences of one stable DOM ID.
 *
 * @param {string} identifier Stable DOM identifier.
 * @return {number} Number of exact ID attributes.
 */
function countMarkupId(identifier) {
    return MARKUP.match(new RegExp(`id="${identifier}"`, "g"))?.length ?? 0;
}

/**
 * Find the complete source range for one non-void element with a stable ID.
 *
 * Matching tags are balanced so nested sections do not truncate a workspace.
 *
 * @param {string} identifier Stable DOM identifier.
 * @return {{start: number, end: number, source: string}} Complete element
 * range and source, including its opening and closing tags.
 * @throws {Error} If the element or its matching closing tag is absent.
 */
function requireElementRange(identifier) {
    const openingPattern = new RegExp(
        `<([a-z][\\w-]*)\\b[^>]*\\bid="${identifier}"[^>]*>`,
        "i"
    );
    const openingMatch = openingPattern.exec(MARKUP);
    if (openingMatch === null) {
        throw new Error(`Required markup element is missing: ${identifier}`);
    }
    const tagName = openingMatch[1];
    const tagPattern = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
    tagPattern.lastIndex = openingMatch.index;
    let depth = 0;
    for (const tagMatch of MARKUP.matchAll(tagPattern)) {
        depth += tagMatch[0].startsWith("</") ? -1 : 1;
        if (depth === 0) {
            const end = tagMatch.index + tagMatch[0].length;
            return {
                start: openingMatch.index,
                end,
                source: MARKUP.slice(openingMatch.index, end),
            };
        }
    }
    throw new Error(`Required markup element is not closed: ${identifier}`);
}

test("saved-layer recovery stays outside every capability-disabled workspace", () => {
    const recovery = requireElementRange("show-unavailable-map-layers");
    for (const id of ["control-panel", "map-tools-toolbar", "map-inspection"]) {
        const workspace = requireElementRange(id);
        assert.ok(recovery.end <= workspace.start || recovery.start >= workspace.end,
            `Unavailable layers must remain reachable when ${id} is hidden or inert`);
    }
    assert.equal(countMarkupId("show-unavailable-map-layers"), 1);
});

test("the sidebar groups Catalog, GeoServer and Processing behind System status", () => {
    const panel = requireElementRange("control-panel");
    const operationalStatus = requireElementRange(
        "eomap-operational-status-region"
    );
    const catalogState = requireMarkupPosition("system-state");
    const renderingState = requireMarkupPosition("rendering-diagnostics");

    const toggle = requireElementRange("toggle-operational-status");
    assert.ok(panel.start < toggle.start && toggle.end < operationalStatus.start);
    assert.ok(operationalStatus.start < catalogState);
    assert.ok(catalogState < renderingState);
    assert.ok(renderingState < operationalStatus.end);
    assert.match(
        panel.source,
        /class="panel-content workspace-disclosures"[^>]*id="eomap-tools-workbench"[^>]*aria-label="Map panels"/s
    );
    assert.doesNotMatch(panel.source, /role="tab(?:list|panel)?"/);
    assert.match(
        panel.source,
        /id="toggle-operational-status"[^>]*aria-label="System status"[^>]*aria-controls="eomap-operational-status-body"[^>]*aria-expanded="false"[^>]*>/s
    );
    assert.match(toggle.source, /<svg[^>]*aria-hidden="true".*?<\/svg>.*?System status.*?<svg[^>]*class="map-panel-icon status-chevron"/s);
    assert.match(requireElementRange("eomap-operational-status-body").source, /id="app-version"/);
    assert.match(
        panel.source,
        /id="eomap-operational-status-body"[^>]*aria-hidden="true"[^>]*hidden/s
    );
});

test("compact header owns branding and actions while alerts stay outside hidden details", () => {
    const header = requireElementRange("workbench-commands");
    const panel = requireElementRange("app-header");
    assert.match(panel.source, /id="collapse-panel"/);
    assert.ok(panel.end < requireElementRange("eomap-tools-workbench").start,
        "Hide panel must remain reachable when the data controls are locked");
    assert.ok(/#app-header\s*\{[^}]*grid-row:\s*2\b[^}]*justify-self:\s*end/.test(STYLESHEET),
        "Hide panel belongs at the end of the Map layers heading row");
    const status = requireElementRange("eomap-operational-status-region");
    const body = requireElementRange("eomap-operational-status-body");
    for (const id of ["app-title", "app-subtitle"]) {
        assert.match(header.source, new RegExp(`id="${id}"`));
    }
    assert.match(header.source, /class="panel-identity"/);
    for (const [mode, label] of [
        ["pan", "Pan map"], ["pixel", "Inspect point"], ["box", "Raster histogram"], ["lasso", "Lasso features"],
    ]) {
        const button = header.source.match(new RegExp(`<button[^>]*data-task-mode="${mode}"[^>]*>`))[0];
        assert.match(button, /data-map-shortcuts/);
        assert.ok(button.includes(`aria-label="${label}"`));
        assert.ok(button.includes(`title="${label}"`));
        assert.doesNotMatch(button, /aria-keyshortcuts=/);
    }
    assert.match(STYLESHEET, /#workbench-commands \[data-task-mode\]::after\s*\{[^}]*content: attr\(aria-keyshortcuts\)/,
        "The visible keycap uses the shortcut announced for the button");
    assert.match(header.source, /<a id="app-title-hat"[^>]*href="https:\/\/isitchristmas\.com\/"/);
    const hat = requireElementRange("app-title-hat");
    assert.match(hat.source, /target="_blank" rel="noopener noreferrer"/);
    assert.doesNotMatch(hat.source, /\shidden\b/);
    assert.match(hat.source, /<img src="\.\/src\/santa-hat\.svg" alt="Is it Christmas\? \(opens in a new tab\)"/);
    assert.match(STYLESHEET, /#app-title-hat\s*\{[^}]*position:\s*absolute/);
    assert.doesNotMatch(STYLESHEET, /#app-title-hat\s*\{[^}]*pointer-events:\s*none/);
    assert.match(panel.source, /class="panel-header-actions"/);
    assert.doesNotMatch(MARKUP, /Earth observation workspace|operational-status-heading/);
    assert.ok(header.end < status.start);
    assert.match(body.source, /id="system-state".*id="rendering-diagnostics".*id="processing-status"/s);
    assert.ok(requireElementRange("processing-notice").end < body.start);
    for (const id of ["catalog-state-announcement", "rendering-state-announcement", "processing-state-announcement"]) {
        const announcement = requireElementRange(id);
        assert.ok(status.start < announcement.start && announcement.end < body.start);
        assert.match(announcement.source, /role="status"[^>]*aria-live="polite"/s);
        assert.doesNotMatch(announcement.source, /aria-hidden|\shidden(?:\s|>)/);
    }
    assert.match(STYLESHEET, /\.panel-header\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto/s);
    assert.match(STYLESHEET, /\.panel-identity\s*\{[^}]*min-width:\s*0/s);
    assert.match(STYLESHEET, /\.panel-header-actions\s*\{[^}]*display:\s*flex[^}]*flex-shrink:\s*0/s);
    assert.doesNotMatch(STYLESHEET, /\.panel-header \.subtitle\s*\{[^}]*display:\s*none/s);
    assert.match(STYLESHEET, /\.operational-status-notice:not\(\.visually-hidden\)/);
});

test("Map layers has a details toggle beside its heading and a separate Add data disclosure", () => {
    const catalog = requireElementRange("eomap-catalog-region");
    const layers = requireElementRange("eomap-map-layers-region");
    const heading = requireElementRange("map-layers-heading");
    const dataButton = requireElementRange("toggle-catalog-workspace");
    const info = requireElementRange("toggle-layer-details");
    assert.ok(heading.end < info.start && info.end < dataButton.start && dataButton.end < catalog.start);
    assert.match(info.source, /aria-controls="catalog-item-inspector"/);
    assert.match(info.source, /aria-label="Layer details"/);
    assert.match(info.source, /aria-pressed="false"/);
    assert.match(heading.source, /^<h2 .*tabindex="-1"/);
    assert.doesNotMatch(heading.source, /aria-expanded/);
    assert.match(requireElementRange("close-add-data").source, /aria-controls="eomap-catalog-region"/);
    assert.match(dataButton.source, /aria-controls="eomap-catalog-region" aria-expanded="false"/);
    assert.match(catalog.source.split(">")[0], /\bhidden\b/);
    assert.doesNotMatch(layers.source.split(">")[0], /\shidden(?:\s|$)/);
    for (const [region, toggle] of [[catalog, "toggle-catalog-workspace"], [layers, "map-layers-heading"]]) {
        assert.match(region.source.split(">")[0], /role="region"/);
        assert.ok(region.source.includes(`aria-labelledby="${toggle}"`));
    }
    assert.doesNotMatch(MARKUP, /toggle-raster-interpretation/);
    assert.doesNotMatch(MARKUP, /eomap-raster-interpretation-region/);
    assert.match(
        MARKUP,
        /id="collapse-panel"[^>]*aria-controls="control-panel"[^>]*aria-expanded="true"/s
    );
    assert.match(
        MARKUP,
        /id="open-panel"[^>]*aria-controls="control-panel"[^>]*aria-expanded="false"[^>]*hidden/s
    );
});

test("Catalog owns discovery, inspection, and its explicit layer action only", () => {
    const catalogRegion = requireElementRange("eomap-catalog-region");
    const catalogInspector = requireElementRange("catalog-item-inspector");
    const catalogActions = requireElementRange("catalog-map-actions");

    assert.match(catalogRegion.source, /id="catalog-results-pane"/);
    assert.match(requireElementRange("catalog-results-pane").source, /id="catalog-message"/,
        "the result count hides along with Catalog search");
    assert.match(catalogRegion.source, /id="catalog-search"/);
    assert.match(catalogRegion.source, /id="catalog-search-label">Search catalog</);
    assert.match(catalogRegion.source, /id="catalog-search"[^>]*aria-labelledby="catalog-search-label"/);
    assert.doesNotMatch(catalogRegion.source, /id="catalog-item-inspector"/);
    assert.ok(catalogInspector.start > requireElementRange("control-panel").end);
    assert.ok(catalogInspector.end < requireElementRange("map-inspection").start);
    assert.match(catalogInspector.source, /id="expand-catalog-details"/);
    assert.match(catalogInspector.source, /id="toggle-catalog-layer"/);
    assert.match(catalogInspector.source, />\s*Add to map\s*</);
    assert.match(catalogActions.source, /id="catalog-map-action-status"/);
    assert.match(
        catalogActions.source,
        /id="toggle-catalog-layer"[\s\S]*aria-describedby="catalog-map-action-status"/
    );
    assert.match(catalogInspector.source, /id="catalog-inspector-content"/);
    for (const foreignControl of [
        "catalog-layer-status",
        "map-layer-rendering-announcement",
        "raster-layer-stack",
        "raster-histogram",
    ]) {
        assert.doesNotMatch(
            catalogInspector.source,
            new RegExp(`id="${foreignControl}"`)
        );
    }
});

test("the left style sheet works alongside the independently retained inspection tasks", () => {
    const rendering = requireElementRange("eomap-map-layers-region");
    const editor = requireElementRange("layer-style-editor");
    const panel = requireElementRange("control-panel");
    assert.ok(editor.start > panel.end, "Style editor must be outside sidebar overflow");
    const inspection = requireElementRange("map-inspection");
    assert.ok(editor.start > inspection.end);
    assert.match(editor.source, /popover="manual"/);
    assert.match(inspection.source, /popover="manual"/);
    const directory = requireElementRange("workspace-tool-actions");
    const retained = requireElementRange("map-inspection-tabs");
    assert.match(requireElementRange("settings-panel").source, /id="close-settings"/);
    assert.match(requireElementRange("settings-panel").source, /id="settings-cookie-info"/);
    assert.match(requireElementRange("settings-cookie-info").source, /aria-controls="cookie-info"/);
    const switcher = requireElementRange("open-panels");
    const chooser = requireElementRange("map-tool-chooser"), search = requireMarkupPosition("find-tool");
    assert.ok(switcher.end < retained.start && retained.end < chooser.start);
    assert.ok(chooser.end < search && search < requireElementRange("workbench-commands").end);
    assert.match(MARKUP.slice(search, MARKUP.indexOf(">", search)), /aria-controls="workspace-tool-actions"/);
    assert.match(switcher.source, /aria-controls="open-panels-list"/);
    assert.ok(retained.end < directory.start);
    assert.match(editor.source, /aria-labelledby="layer-style-title"/);
    assert.match(requireElementRange("close-layer-style").source, /aria-label="Close style editor"/);
    assert.match(inspection.source, /aria-label="Choose a tool"/);
    assert.match(retained.source, /aria-label="Open views"/);
    assert.match(retained.source, /id="open-raster-series-dock"[\s\S]*?aria-controls="raster-series"/);
    assert.doesNotMatch(inspection.source, /popovertarget="workspace-tool-actions"/);
    assert.match(
        inspection.source,
        /id="style-inspected-vector-layer"[\s\S]*?aria-controls="layer-style-editor"/
    );
    for (const [tab, panelId] of [
        ["time-series", "vector-time-series"],
        ["feature-profile", "vector-feature-profile"],
        ["annotations", "annotations-panel"],
    ]) {
        const button = requireElementRange(`map-inspection-tab-${tab}`);
        assert.ok(button.start > retained.start && button.end < retained.end);
        assert.ok(button.source.includes(`aria-controls="${panelId}"`));
        assert.ok(requireElementRange(panelId).source.includes(`aria-labelledby="map-inspection-tab-${tab}`));
    }
    for (const id of [
        "layer-style-opacity", "raster-appearance-controls",
    ]) {
        assert.match(editor.source, new RegExp(`id="${id}"`));
        assert.doesNotMatch(rendering.source, new RegExp(`id="${id}"`));
    }
    const colorMode = requireElementRange("vector-style-mode");
    assert.match(colorMode.source, /for="vector-category-field"/);
    assert.match(colorMode.source, /for="vector-graduated-field"/);
    const preview = requireElementRange("vector-style-preview");
    for (const id of ["vector-label-enabled", "vector-style-point-size", "vector-style-stroke-width"]) {
        assert.ok(requireMarkupPosition(id) < preview.start, `${id} should precede the symbol preview`);
    }
    assert.ok(preview.end < requireMarkupPosition("vector-label-fields"));
    assert.ok(requireElementRange("vector-label-fields").end < colorMode.start);
    assert.ok(requireMarkupPosition("vector-style-stroke-opacity") < requireMarkupPosition("vector-category-fields"));
    const categoryImport = requireElementRange("vector-category-csv-root");
    assert.match(categoryImport.source, /^<details\b[^>]*>\s*<summary[^>]*>Import categories from CSV<\/summary>/);
    assert.doesNotMatch(categoryImport.source, /^<details\b[^>]*\bopen\b/);
    const histogram = requireElementRange("map-histogram-panel");
    const pairedStyle = requireElementRange("raster-bivariate-style-ranges");
    const axes = requireElementRange("raster-bivariate-axes");
    assert.ok(axes.start > histogram.start && axes.end < requireMarkupPosition("raster-bivariate-statistics"));
    for (const id of ["raster-bivariate-x", "raster-bivariate-y", "swap-raster-bivariate-axes", "raster-bivariate-zoom"]) {
        assert.match(axes.source, new RegExp(`id="${id}"`));
    }
    assert.ok(pairedStyle.start > histogram.start && pairedStyle.end < histogram.end);
    for (const id of [
        "raster-bivariate-panel", "raster-bivariate-palette", "raster-bivariate-legend",
    ]) {
        assert.match(pairedStyle.source, new RegExp(`id="${id}"`));
        assert.doesNotMatch(editor.source, new RegExp(`id="${id}"`));
        assert.doesNotMatch(rendering.source, new RegExp(`id="${id}"`));
    }
    assert.match(rendering.source, /id="raster-layer-stack"/);
    assert.doesNotMatch(MARKUP, /id="open-histogram-map-layers"/);
    assert.match(STYLESHEET, /#map-inspection\s*\{[^}]*position:\s*fixed/s);
    assert.match(STYLESHEET, /--map-workspace-height:\s*calc\(100dvh - 2 \* var\(--heat-bar-height, 0px\)\)/);
    assert.match(STYLESHEET, /#map-inspection\s*\{[^}]*height:\s*calc\(var\(--map-workspace-height\) - 2 \* var\(--workspace-edge\) - var\(--map-tools-height, 0px\)\)/s);
    assert.match(STYLESHEET, /\.map-inspection-panels\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*hidden/s);
    assert.match(STYLESHEET, /#map-inspection\s*\{[^}]*pointer-events:\s*none/s);
    assert.match(
        STYLESHEET,
        /\.open-view-button\s*\{[^}]*overflow-wrap:\s*anywhere/s
    );
    assert.match(STYLESHEET, /#map-histogram-panel,\s*#raster-series,\s*#annotations-panel,\s*#models-panel,\s*#planning-panel,\s*#settings-panel,\s*#vector-filter-panel,\s*#vector-feature-inspector,\s*#vector-time-series,\s*#vector-feature-profile\s*\{[^}]*height:\s*100%[^}]*overflow-y:\s*auto/s);
    assert.doesNotMatch(STYLESHEET, /\.map-inspection-panels:has\(/);
});

test("Map contents has one heading and collapse control with no nested list widget", () => {
    const rendering = requireElementRange("eomap-map-layers-region");
    const stack = requireElementRange("raster-layer-stack");
    assert.doesNotMatch(rendering.source, /<h[1-6]\b|workspace-region-heading/);
    assert.match(rendering.source, /aria-labelledby="map-layers-heading"/);
    assert.match(rendering.source, /Your map has no layers\. Choose Add data to get started\./);
    assert.match(stack.source, /id="raster-layer-list" aria-label="Map layers"/);
    assert.match(stack.source, /id="raster-layer-stack-status"[^>]*role="status"/s);
    assert.doesNotMatch(stack.source, /aria-expanded|aria-controls/);
    for (const obsolete of [
        "eomap-map-layers-heading", "open-map-layer-histograms",
        "raster-layer-stack-heading", "map-layer-widget", "raster-layer-stack-body",
        "raster-layer-widget-count",
    ]) {
        assert.doesNotMatch(MARKUP, new RegExp(obsolete));
        assert.doesNotMatch(STYLESHEET, new RegExp(obsolete));
    }
    assert.doesNotMatch(MARKUP, /Layers on this map|Hide list/);
});


test("resizing the map to read details does not ask to remember the workspace", () => {
  const events = new EventTarget();
  const map = {
    on: (type, handler) => events.addEventListener(type, handler),
    once: (type, handler) => events.addEventListener(type, handler, {once: true}),
  };
  const start = COMPOSITION_SOURCE.indexOf('    leafletMap.on("move', COMPOSITION_SOURCE.indexOf("savedMapViewController.flushWorkspace(!event.persisted)"));
  const end = COMPOSITION_SOURCE.indexOf('    rasterSeries.setArea(', start);
  let writes = 0;
  new Function("leafletMap", "savedMapViewController", COMPOSITION_SOURCE.slice(start, end))(
    map, {scheduleRemember: () => writes++},
  );
  events.dispatchEvent(new Event("moveend"));
  assert.equal(writes, 0, "Leaflet invalidates the canvas size without starting a pan");
  events.dispatchEvent(new Event("movestart"));
  events.dispatchEvent(new Event("moveend"));
  events.dispatchEvent(new Event("moveend"));
  assert.equal(writes, 1);
  events.dispatchEvent(new Event("basemapchange"));
  assert.equal(writes, 2);
});

test("Catalog, provenance and Ask reveal the exact map layer through composition", () => {
    assert.match(COMPOSITION_SOURCE, /onReveal: revealCatalogLayer,/);
    assert.match(COMPOSITION_SOURCE, /action === "reveal"\) return sourceActions\.reveal\(ref\)/);
    assert.match(COMPOSITION_SOURCE, /reveal: item => \{\s*const \[target\] = catalogMapActions\.state\(item\)\.copies;[\s\S]*?revealCatalogLayer\(target\.key\)/);
    assert.match(
        COMPOSITION_SOURCE,
        /function revealCatalogLayer\(key\) \{\s*onRenderingWorkspaceRequested\(\);\s*mapLayerStackView\.revealLayer\(key\)/
    );
    assert.match(
        COMPOSITION_SOURCE,
        /catalogPaneControls\.suspend\(\);\s*layoutController\.showWorkspace\("map-layers"\)/
    );
    assert.match(
        COMPOSITION_SOURCE,
        /onHistogramRequested: \(\) => mapInspection\.showHistogram\([\s\S]*?activate: !selectingMapClick && !\["raster-series", "models"\]\.includes\(mapInspection\.activeTool\)/
    );
    assert.match(
        COMPOSITION_SOURCE,
        /onLayersChange: \(layers, change\) => \{[\s\S]*?!layers\.some\(\(layer\) =>[\s\S]*?layer\.capabilities\?\.statistics && layer\.visible[\s\S]*?mapInspection\.closeHistogram\(false\);/
    );
    assert.doesNotMatch(COMPOSITION_SOURCE, /layoutController\.showWorkspace\("histogram"\)/);
    assert.match(COMPOSITION_SOURCE, /new MapInspectionController\(/);
    assert.doesNotMatch(COMPOSITION_SOURCE, /stopSampleWindowSelection|onHistogramClose/);
});

test("Catalog action state exists before the layer controller's synchronous initial render", () => {
    const actionOwner = COMPOSITION_SOURCE.indexOf("new CatalogMapActions(");
    const actionElements = COMPOSITION_SOURCE.indexOf("const catalogMapActionElements =");
    const layerController = COMPOSITION_SOURCE.indexOf("new MapLayerController(");
    assert.ok(actionOwner >= 0 && actionElements >= 0 && layerController >= 0);
    assert.ok(actionOwner < layerController);
    assert.ok(actionElements < layerController);
});

test("Catalog action lifecycle does not import or inspect map, analysis, style or DOM implementations", () => {
    assert.doesNotMatch(CATALOG_ACTION_SOURCE,
        /from\s+["'][^"']*(?:\/(?:map|layer-style-editor|catalog-map-action-view)\.js|\/(?:map-layers|raster|vector|processing)\/[^"']*)["']/);
    assert.doesNotMatch(CATALOG_ACTION_SOURCE,
        /\b(?:document|window|leafletMap|catalogState|mapLayerController|rasterVisualization|layerStyleEditor)\b/);
    assert.doesNotMatch(CATALOG_ACTION_SOURCE,
        /\b(?:querySelector|addEventListener|createElement|textContent|classList)\b/);
});

test("composition forwards inspection layout and CSS does not infer it from changing tool contents", () => {
    assert.match(COMPOSITION_SOURCE, /onLayoutChange: layout => layoutController\.setInspectionLayout\(layout\)/);
    assert.doesNotMatch(STYLESHEET, /#app:has\(#map-inspection/);
    assert.doesNotMatch(STYLESHEET, /#map-inspection:has\(/);
    assert.match(STYLESHEET, /#app\[data-inspection-expanded="true"\]/);
    assert.match(STYLESHEET, /#app\[data-inspection-wide="true"\]/);
    const sheet = STYLESHEET.slice(STYLESHEET.indexOf(':has(> #map-inspection[data-active-tool="histogram"]:not([data-detail="true"]))'));
    assert.match(sheet, /@media \(min-width: 900px\)\s*\{\s*--map-frame-bottom:\s*calc\(var\(--status-height\) \+ var\(--inspection-sheet-height\)\)/,
        "Layer details with a bottom histogram must leave the sampled map above the chart");
    assert.match(STYLESHEET, /#app \.map-frame\s*\{[^}]*bottom:\s*var\(--map-frame-bottom\)/,
        "Leaflet must size the map to the exposed region so the sample remains in view");
    const vectorStyle = STYLESHEET.split(":has(> #layer-style-editor:popover-open #layer-vector-style:not([hidden]))")[1];
    assert.ok(vectorStyle, "Only an open vector popover should reserve editor space");
    assert.match(vectorStyle, /--right-edge:\s*var\(--style-sheet-width\)/,
        "The map and floating editor must use the same right edge even with the tools folded");
    assert.match(vectorStyle, /--left-edge:\s*var\(--active-workspace-width\);\s*--map-controls-left:\s*0px/,
        "Keep the map center clear of the Catalog and offset Leaflet controls only once");
    assert.match(vectorStyle, /--map-frame-bottom:\s*calc\(var\(--status-height\) \+ var\(--style-sheet-height\)\)/,
        "On a small desktop with the Catalog or details open the map must end above the editor");
    const geometry = STYLESHEET.match(/#app\.is-editing-vector-geometry \.map-frame\s*\{([^}]*)\}/)?.[1];
    assert.ok(geometry, "Edit geometry must reclaim the space occupied by the hidden panels");
    assert.match(geometry, /--left-edge:\s*var\(--layer-column-width\);\s*--right-edge:\s*0px/,
        "Only the layer column belongs to the geometry editor");
    assert.match(STYLESHEET, /\.vector-geometry-editor\s*\{[^}]*position:\s*fixed;[^}]*width:\s*var\(--layer-column-width\)/,
        "The editor must stay beside the map so its controls do not obscure vertex handles");
    assert.match(STYLESHEET, /\.vector-geometry-editor\s*\{[^}]*select\s*\{[^}]*max-width:\s*100%/,
        "Long polygon identifiers must not push the overlap chooser outside the editor");
    const smallDesktop = STYLESHEET.split("@media (min-width: 900px) and (max-width: 1199px) {")[1];
    const drawing = smallDesktop.match(/#app \.map-frame:has\(\.is-editing-annotation\)\s*\{([^}]*)\}/)?.[1];
    assert.ok(drawing, "Drawing must reclaim the space reserved for hidden panels on small desktops");
    assert.match(drawing, /--left-edge:\s*var\(--layer-column-width\);\s*--right-edge:\s*0px/);
    assert.match(drawing, /--map-controls-left:\s*0px/, "The hidden Catalog must not offset drawing controls");
    assert.match(smallDesktop, /\.annotation-editor-strip\s*\{[^}]*position:\s*fixed;[^}]*width:\s*var\(--layer-column-width\)/,
        "The drawing editor belongs in the unused layer column beside the map");
});

test("composition forwards compatible areas and preserves hidden-layer recovery when a click has no raster", () => {
    assert.match(
        COMPOSITION_SOURCE,
        /if \(rasterValues \|\| histogramBox\) \{[\s\S]*?rasterClickSelected = rasterVisualization\.exploreAt\(event\.latlng, \{\s*histogram: histogramBox,\s*inspectPoint: rasterValues,\s*onSelected: area => \{\s*if \(area\?\.kind === "polygonArea"\) return;\s*updateRasterSeriesArea\(area, [^;]+\);\s*\},\s*\}\);[\s\S]*?if \(!rasterClickSelected\) \{\s*if \(histogramBox && !inspectedRaster\?\.hidden\) mapInspection\.closeHistogram\(false\);\s*if \(histogramBox\) \{\s*const box = validPosition && mapInspection\.activeTool === "raster-series" && rasterSeries\.usesMapSamplingBox\s*\? rasterVisualization\.selectSamplingBox\(event\.latlng\) : null;\s*updateRasterSeriesArea\(box, box \? "Sampling box" : ""\);/
    );
    assert.match(COMPOSITION_SOURCE, /if \(featurePicking\) \{\s*void vectorFeatureInspector\.inspect\(event, \{\s*keepSelection: mapInspection\.minimized \|\| mapInspection\.activeTool !== "point",\s*onPointSample: \(sample, options\) => pointInspection\.setFeatureSample\(sample, options\),?\s*\}\);\s*annotations\?\.inspectAt\(event\.latlng, \{activate: mapInspection\.activeTool === "annotations"\}\);\s*\}/);
    assert.match(COMPOSITION_SOURCE, /if \(!rasterValues && !featurePicking && !histogramBox\) return/);
});

test("retained layer information uses the named inspector and leaves Catalog search and analysis alone", () => {
    const start = COMPOSITION_SOURCE.indexOf("    function inspectRetainedMapLayer(");
    const information = COMPOSITION_SOURCE.slice(start, COMPOSITION_SOURCE.indexOf("    catalogLayerZoom.addEventListener", start));
    assert.match(information, /catalogPaneControls\.showInspector\(\{\s*layerKey: key, title: layer\.label/);
    assert.doesNotMatch(information, /selectCatalogItem|onCatalogWorkspaceRequested|rasterVisualization/);
});

test("start raster downloads only at the map layer and keep recovery inside its window", () => {
    assert.doesNotMatch(MARKUP, /id="(?:open-raster-clips|map-inspection-tab-raster-clips|raster-clips-panel|raster-clips-form)"/);
    const sheet = requireElementRange("raster-download-sheet").source;
    assert.match(sheet, /Download raster/);
    assert.match(sheet, /Recent downloads/);
    assert.match(sheet, /Prepare GeoTIFF/);
});

test("histogram placement owns the single box editor and the map remains unobstructed", () => {
    const panel = requireElementRange("control-panel");
    const exploration = requireElementRange("map-histogram-panel");
    assert.equal(countMarkupId("raster-sampling-disclosure"), 0, "Area histograms use only the map square");
    assert.ok(requireElementRange("raster-bivariate-controls").start < requireElementRange("map-histogram-overview").start,
        "Compare in 2D belongs above the charts");
    assert.equal(countMarkupId("histogram-task-scope"), 0, "Layer names belong on their charts");
    assert.match(requireElementRange("map-inspection-context").source, /\shidden\b/);
    assert.match(requireElementRange("raster-download-new").source, />Change area<\/button>/);
    const toolbar = requireElementRange("map-tools-toolbar");
    const picker = requireElementRange("histogram-area-picker").source;
    const area = requireElementRange("histogram-area").source;
    assert.match(area, /role="radiogroup" aria-label="Sample area"/);
    assert.doesNotMatch(area, /<select/);
    assert.match(picker, /<label[^>]*>\s*Layer\s*<select id="histogram-polygon-layer"/);
    assert.deepEqual([...area.matchAll(/<input\b[^>]*type="radio" name="histogram-area"[^>]*>\s*<span>([^<]*)<\/span>/g)]
        .map(match => match[1]), ["Sampling box", "Selected polygons", "Polygon layer"]);
    const box = requireElementRange("raster-map-box-controls");
    const placement = requireElementRange("histogram-placement-page");
    assert.ok(box.start > placement.start && box.end < placement.end, "the width slider starts on the placement page");
    assert.doesNotMatch(toolbar.source, /raster-sampling|raster-sample-window/);
    assert.equal(countMarkupId("raster-sample-window-range"), 1);
    assert.equal(countMarkupId("raster-sample-window-number"), 1);
    assert.doesNotMatch(MARKUP, /id="(?:raster-sampling-tool|histogram-box-width|histogram-result-width)"/);
    assert.match(box.source, /Alt[^<]*scroll/i);
    assert.ok(exploration.start > panel.end);
    assert.match(exploration.source, /role="region"/);
    assert.match(exploration.source, /aria-labelledby="map-click-histogram"/);
    for (const id of [
        "raster-comparison-mode",
        "raster-histogram-list",
        "raster-histogram",
        "raster-bivariate-statistics",
    ]) {
        assert.match(exploration.source, new RegExp(`id="${id}"`));
        assert.doesNotMatch(panel.source, new RegExp(`id="${id}"`));
    }
    const areas = requireElementRange("raster-download-areas");
    for (const choice of ["viewport", "whole", "box", "polygons"]) {
        assert.match(areas.source, new RegExp(`type="radio" name="raster-download-area" value="${choice}"`));
    }
    assert.match(requireElementRange("raster-bivariate-controls").source, /Compare in 2D/);
    assert.match(exploration.source, /Show a raster layer/);
    assert.match(requireElementRange("raster-histogram-list").source,
        /aria-label="Raster histograms"/);
    assert.doesNotMatch(MARKUP, /analysis-aoi-disclosure|toggle-analysis-aoi/);
});

test("the panel switcher groups opened analysis views and pairs each view with its own close control", () => {
    const navigation = requireElementRange("retained-map-tasks");
    const histogram = requireElementRange("map-histogram-panel");
    for (const [id, panel, caption] of [
        ["map-inspection-tab-details", "catalog-item-inspector", "Details"],
        ["map-click-histogram", "map-histogram-panel", "Raster histogram"],
        ["open-raster-series-dock", "raster-series", "Raster statistics"],
        ["map-inspection-tab-feature", "vector-feature-inspector", "Features"],
    ]) {
        const control = requireElementRange(id);
        assert.ok(control.start > navigation.start && control.end < navigation.end);
        assert.ok(control.source.includes(`aria-controls="${panel}"`));
        assert.match(control.source, /^<button\b[^>]*type="button"/);
        assert.doesNotMatch(control.source, /role="tab"/);
        assert.match(requireElementRange(panel).source, /role="region"|<section[^>]+aria-labelledby=/);
        assert.ok(control.source.includes(`>${caption}</button>`));
    }
    assert.ok(navigation.end < histogram.start);
    const tabs = requireElementRange("map-inspection-tabs");
    for (const [tabId, closeId] of [
        ["map-inspection-tab-details", "close-open-details"],
        ["map-click-histogram", "close-map-histogram"],
        ["open-raster-series-dock", "close-raster-series"],
        ["map-inspection-tab-feature", "close-vector-inspector"],
        ["map-inspection-tab-models", "models-close"],
        ["map-inspection-tab-planning", "close-planning"],
        ["map-inspection-tab-annotations", "close-annotations"],
        ["map-inspection-tab-time-series", "close-vector-time-series"],
        ["map-inspection-tab-feature-profile", "close-vector-feature-profile"],
        ["map-inspection-tab-filter", "close-map-vector-filter"],
    ]) {
        const tab = requireElementRange(tabId);
        const close = requireElementRange(closeId);
        assert.equal(countMarkupId(closeId), 1);
        assert.ok(tab.end <= close.start && close.end < tabs.end &&
            MARKUP.slice(tab.end, close.start).trim() === "", `${closeId} must be directly beside ${tabId}`);
        assert.match(close.source, /aria-label="Close [^"]+"/);
    }
    assert.doesNotMatch(requireElementRange("raster-series").source, /About Raster statistics|map-histogram-toolbar/);
    assert.match(navigation.source, /Open views/);
    for (const removed of ["map-click-navigation", "map-click-summary", "map-click-feature", "open-raster-series-histogram", "map-histogram-heading"]) {
        assert.equal(countMarkupId(removed), 0);
    }
    assert.doesNotMatch(STYLESHEET, /max-height: 45%|\.map-click-results|\.map-click-summary/);
});

test("histogram comparison is labeled at the top and paired results precede their status", () => {
    assert.match(requireElementRange("close-map-histogram").source,
        /aria-label="Close Raster histogram">×/);
    assert.match(requireElementRange("map-click-histogram").source,
        />Raster histogram</);
    const mode = requireElementRange("raster-bivariate-controls");
    assert.match(mode.source, /role="tablist"/);
    assert.match(mode.source, /id="histogram-1d" role="tab" aria-label="1D histogram" aria-selected="true" aria-controls="histogram-1d-results"/);
    assert.match(mode.source, /id="histogram-2d" role="tab" aria-label="2D histogram" aria-selected="false" aria-controls="raster-bivariate-statistics"/);
    assert.match(STYLESHEET, /:not\(:has\(#raster-comparison-mode:checked\)\)\s+#inspected-layer-key\s*\{\s*display:\s*flex/,
        "The single-raster name and swatch must stay out of the paired histogram header.");
    for (const panel of ["histogram-1d-results", "raster-bivariate-statistics"]) {
        assert.match(requireElementRange(panel).source, /role="tabpanel"/);
    }
    assert.match(mode.source, /aria-describedby="raster-bivariate-status"/);
    for (const id of ["raster-histogram-list", "raster-histogram", "raster-bivariate-statistics"]) {
        assert.ok(mode.end < requireElementRange(id).start, `${id} follows the comparison choice`);
    }
    assert.ok(requireMarkupPosition("raster-bivariate-histogram") < requireMarkupPosition("raster-bivariate-statistics-status"));
    assert.match(STYLESHEET, /#map-inspection\s*\{[^}]*overflow:\s*visible/s);
    assert.match(STYLESHEET, /#map-histogram-panel,[^{]*\{[^}]*height:\s*100%[^}]*overflow-y:\s*auto/s);
    assert.match(STYLESHEET, /\.map-histogram-toolbar\s*\{[^}]*display:\s*flex[^}]*justify-content:\s*space-between/s);
    assert.match(STYLESHEET, /\.map-histogram-toolbar h2\s*\{[^}]*font-size:\s*1rem/s);
    assert.match(STYLESHEET, /#map-histogram-panel \.raster-bivariate-statistics,\s*#map-histogram-panel \.raster-histogram\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s);
    assert.doesNotMatch(MARKUP, /Inspect features|Select map window|Sample map center/);
});

test("stylesheet retains its reduced-motion override", () => {
    // Source-level smoke check; this does not emulate the user's media preference.
    assert.match(
        STYLESHEET,
        /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*transition-duration:\s*0\.01ms !important/s
    );
});

test("former map widgets are bounded sections inside their owning panel", () => {
    assert.match(
        STYLESHEET,
        /\.raster-layer-stack\s*\{[^}]*position:\s*static[^}]*width:\s*100%[^}]*max-height:\s*none[^}]*box-shadow:\s*none/s
    );
    assert.match(
        STYLESHEET,
        /\.raster-histogram\s*\{[^}]*position:\s*static[^}]*width:\s*100%[^}]*max-height:\s*none[^}]*box-shadow:\s*none/s
    );
    assert.match(
        STYLESHEET,
        /\.raster-histogram-list\s*\{[^}]*display:\s*grid[^}]*gap:\s*8px/s
    );
});

test("map overlays retain explicit non-reparenting region ownership", () => {
    const map = requireElementRange("map");
    const timeline = requireElementRange("temporal-scrubber");
    assert.ok(map.end <= timeline.start || timeline.end <= map.start,
        "Timeline controls must be outside the map's pointer event path");
    assert.equal(/#map:has\([^{}]*(?:timeline-range|heat-map-progress)[^{}]*::after/.test(STYLESHEET), false,
        "Calculation progress must leave the map in color");
    assert.match(timeline.source, /data-timeline="feedback"[^>]*role="status"/);
    assert.match(
        map.source,
        /id="map"[^>]*role="region"[^>]*data-eomap-region="map-layers"/s
    );
    assert.match(
        MARKUP,
        /id="map-histogram-panel"[^>]*role="region"/s
    );
});

test("Legend stays in Map layers and live credits sit between map actions and basemap", () => {
    const coordinates = COMPOSITION_SOURCE.indexOf("addMapCoordinateGuide(L, leafletMap)");
    const place = COMPOSITION_SOURCE.indexOf('addBottomLeftMapButton(L, leafletMap, document.querySelector("#map-find-place"))');
    assert.ok(place >= 0 && place < coordinates, "Mount Find a place before Coordinates so it appears on the right");
    assert.match(requireElementRange("map-find-place").source, />Find a place<\/button>$/);
    assert.ok(coordinates >= 0);
    assert.doesNotMatch(COMPOSITION_SOURCE, /\.workbench-legend/);
    assert.doesNotMatch(STYLESHEET, /#layer-legend-dock/);
    assert.ok(requireElementRange("expand-layer-keys"));
    assert.ok(/\.leaflet-control-attribution\s*\{[^}]*grid-column:\s*2\b/.test(STYLESHEET),
        "Leave the middle column for Leaflet's attribution links");
    assert.ok(/\.eolab-basemap-control\s*\{[^}]*grid-column:\s*3\b/.test(STYLESHEET),
        "The basemap selector belongs at the far right");
    assert.ok(/\.leaflet-control-attribution\s*\{[^}]*grid-column:\s*1 \/ -1[^}]*grid-row:\s*3\b/.test(STYLESHEET),
        "When space runs out, give the credits their own full-width line");
    assert.ok(!/#map-inspection\s*\{[^}]*margin-bottom:\s*var\(--map-row-space\)/.test(STYLESHEET),
        "Minimized AskEO must not shift the inspection sheet over the credits");
});

test("Choose a tool opens one native directory with Hide panel first and Back after the heading", () => {
    const actions = requireElementRange("workspace-tool-actions");
    const dock = requireElementRange("map-inspection");
    assert.ok(actions.start > dock.start && actions.end < dock.end);
    assert.doesNotMatch(actions.source, /popover="auto"/);
    assert.doesNotMatch(actions.source, /role="menu(?:item)?"/);
    for (const id of ["open-ask-eolab", "open-raster-series", "toggle-map-legend", "open-settings"]) {
        assert.match(actions.source, new RegExp(`id="${id}"`));
        assert.equal(countMarkupId(id), 1);
    }
    const ask = requireElementRange("ask-eolab-page");
    assert.ok(ask.start > dock.end, "Ask stays open outside the active tool");
    assert.match(ask.source, /popover="manual" role="dialog"/);
    assert.match(requireElementRange("open-ask-eolab").source, /aria-controls="ask-eolab-page"/);
    const chooser = requireElementRange("map-tool-chooser");
    assert.match(chooser.source, /aria-controls="workspace-tool-actions"/);
    const back = requireElementRange("map-task-back");
    const heading = requireElementRange("task-directory-heading");
    assert.match(chooser.source, /aria-label="Tools"/);
    assert.match(heading.source, /Choose a tool\s*<\/h2>/);
    assert.ok(heading.end < actions.start, "The directory heading belongs in the header");
    const hide = requireElementRange("toggle-map-inspection-dock");
    assert.ok(chooser.end < dock.start && dock.start < hide.start && hide.end < heading.start);
    assert.ok(heading.end < back.start && back.end < actions.start);
    for (const [id, mode, label] of [
        ["task-inspect-point", "pixel", "Inspect point"],
        ["task-inspect-histogram", "box", "Raster histogram"],
        ["task-lasso-features", "lasso", "Lasso features"],
    ]) {
        const command = requireElementRange(id);
        assert.ok(command.start > actions.start && command.end < actions.end);
        assert.ok(command.source.includes(`data-task-mode="${mode}"`));
        assert.doesNotMatch(command.source, /aria-keyshortcuts=/);
        assert.ok(command.source.includes(`<strong>${label}</strong>`));
        assert.doesNotMatch(command.source, /<kbd\b/);
    }
    const heatMap = requireElementRange("open-heat-map");
    assert.ok(heatMap.source.includes("<small>See how many rasters meet their cutoffs at each location.</small>"));
    const shortcut = requireElementRange("sampler-pan");
    assert.doesNotMatch(shortcut.source, /aria-keyshortcuts=/);
    assert.match(shortcut.source, />\s*Pan map\s*<\/button>/);
    assert.doesNotMatch(shortcut.source, /aria-label=/);
    assert.match(shortcut.source, /data-task-mode="pan"/);
    assert.equal(countMarkupId("task-pan-map"), 0);
    const planning = requireElementRange("open-planning");
    const library = requireElementRange("models-library");
    assert.ok(requireElementRange("models-library-items").end < requireElementRange("planning-tools").start,
        "Land use follows all calculation sections in keyboard order");
    assert.ok(planning.start > library.start && planning.end < library.end);
    assert.doesNotMatch(MARKUP, /id="(?:map-tools-more|map-inspection-more|open-raster-clips-dock)"/);
});

test("the task panel owns its navigation and the map toolbar owns filter indicators", () => {
    const toolbar = requireElementRange("map-tools-toolbar");
    const dock = requireElementRange("map-inspection");
    assert.equal(countMarkupId("map-action"), 0, "the map must not show a second action chooser");
    assert.equal(countMarkupId("map-interaction-tools"), 0);
    const status = requireElementRange("map-interaction-status");
    assert.match(status.source, /role="status"/);
    assert.ok(status.end < toolbar.start);

    assert.ok(requireElementRange("open-map-tools").end < toolbar.start);
    assert.ok(toolbar.end < dock.start);
    for (const id of ["map-tool-chooser", "toggle-map-inspection-dock", "map-filter-indicators"]) {
        const control = requireElementRange(id);
        const owner = id === "map-tool-chooser" ? requireElementRange("workbench-commands") :
            id === "map-filter-indicators" ? toolbar : dock;
        assert.ok(control.start > owner.start && control.end < owner.end);
        assert.equal(countMarkupId(id), 1);
    }
    assert.equal(countMarkupId("map-inspection-more-summary"), 0);
    assert.equal(countMarkupId("map-inspection-filter-indicators"), 0);
});

test("supporting analysis controls preserve native buttons, clear names and disclosure targets", () => {
    for (const [id, label] of [
        ["open-models", "Data tools"],
        ["open-model-runs", "View runs"],
        ["resume-model-setup", "Resume tool setup"],
    ]) {
        assert.ok(requireElementRange(id).source.includes(`<strong>${label}</strong>`), `${id} names its destination`);
    }
    assert.match(requireElementRange("models-heading").source, /tabindex="-1">Data tools<\/h2>$/);
    assert.equal(countMarkupId("models-tabs"), 0);
    assert.match(requireElementRange("models-page").source, /role="region" aria-label="Data tools"/);
    assert.match(requireElementRange("map-tool-chooser").source, /aria-controls="workspace-tool-actions"/);
    const hidePanel = requireElementRange("toggle-map-inspection-dock").source;
    assert.match(hidePanel, /aria-controls="map-inspection" aria-expanded="true"/);
    assert.match(hidePanel, /<svg [^>]*aria-hidden="true"[^>]*>.*?<\/svg>\s*<span>Hide panel<\/span>/s);
    const timeline = requireElementRange("temporal-scrubber").source;
    assert.match(timeline, /data-timeline="close"[^>]*aria-label="Hide timeline"[^>]*>\s*<svg [^>]*aria-hidden="true"[^>]*>.*?<\/svg>\s*<span>Hide<\/span>/s);
    assert.match(timeline, /data-timeline="options"[^>]*aria-expanded="false" aria-controls="timeline-options"/);
    assert.match(timeline, /id="timeline-options"[^>]* hidden>/);
    const placeSearch = requireElementRange("map-place-search").source;
    assert.match(placeSearch, /<button [^>]*map-panel-collapse[^>]*aria-label="Close place search"[^>]*>\s*<svg [^>]*aria-hidden="true"/);
    for (const id of ["map-find-place", "toggle-place-search"]) {
        const command = requireElementRange(id).source;
        assert.match(command, /Find a place/);
        assert.match(command, /aria-controls="map-place-search" aria-expanded="false" hidden/);
    }
    assert.match(requireElementRange("open-map-tools").source, /aria-expanded="false"/);
    for (const id of ["workspace-tool-actions", "retained-map-tasks", "map-inspection-tabs", "map-inspection-panels"]) {
        assert.equal(countMarkupId(id), 1, `supporting control target ${id} exists once`);
    }
    for (const [id, accessibleName] of [
        ["models-close", "Close tool setup"],
        ["close-annotations", "Close polygon editor"],
        ["close-raster-series", "Close raster statistics"],
        ["close-vector-inspector", "Close feature inspector"],
        ["close-vector-time-series", "Close feature comparison"],
        ["close-vector-feature-profile", "Close feature plot"],
        ["close-map-histogram", "Close Raster histogram"],
        ["close-map-vector-filter", "Close filter editor"],
    ]) {
        const {source} = requireElementRange(id);
        assert.match(source, /^<button\b[^>]*\btype="button"/, `${id} remains keyboard-operable`);
        assert.equal(countMarkupId(id), 1);
        if (accessibleName) assert.ok(source.includes(`aria-label="${accessibleName}"`), `${id} names its panel`);
        assert.match(source, />×<\/button>$/);
        assert.doesNotMatch(source, /\btabindex="-1"|\sdisabled(?:\s|>)/, `${id} remains reachable`);
    }
});

test("semantic regions preserve one DOM instance of every owned control", () => {
    const uniqueIdentifiers = [
        "control-panel",
        "system-state",
        "rendering-diagnostics",
        "toggle-operational-status",
        "eomap-operational-status-body",
        "toggle-catalog-workspace",
        "eomap-catalog-region",
        "catalog-search",
        "catalog-results",
        "catalog-item-inspector",
        "toggle-catalog-layer",
        "map-layers-heading",
        "eomap-map-layers-region",
        "raster-layer-stack",
        "raster-appearance-controls",
        "layer-style-heading",
        "raster-sampling-editor",
        "raster-sampling-area-summary",
        "raster-map-box-controls",
        "raster-sample-window-range",
        "raster-histogram-list",
        "raster-histogram",
        "raster-histogram-detail-layer",
        "raster-cursor-values",
        "raster-cursor-position",
        "raster-cursor-value-list",
        "raster-cursor-value-limit",
        "raster-cursor-copy-feedback",
        "restore-raster-cursor-values",
        "map-inspection",
        "map-inspection-panels",
        "map-inspection-tabs",
        "map-inspection-tab-feature",
        "map-inspection-tab-time-series",
        "map-inspection-tab-feature-profile",
        "retained-map-tasks",
        "map-click-histogram",
        "open-raster-series-dock",
        "task-inspect-histogram",
        "close-layer-style",
        "layer-style-editor",
        "toggle-map-inspection-dock",
        "map-histogram-panel",
        "close-map-histogram",
        "layer-style-editor",
    ];

    for (const identifier of uniqueIdentifiers) {
        assert.equal(countMarkupId(identifier), 1, identifier);
    }
    const allIdentifiers = [...MARKUP.matchAll(/id="([^"]+)"/g)].map(
        (match) => match[1]
    );
    const duplicateIdentifiers = allIdentifiers.filter(
        (identifier, index) => allIdentifiers.indexOf(identifier) !== index
    );
    assert.deepEqual(duplicateIdentifiers, []);
});

test("compact Map layers keeps Lasso counts and visitor changes visible without expanding source details", () => {
    const compactRows = STYLESHEET.match(/\.raster-layer-row \.map-layer-metadata\s*{\s*\.map-layer-kind[^}]*}/)?.[0];
    assert.match(STYLESHEET, /\.map-layer-details\s*{\s*position: fixed/, "Opening actions leaves row geometry unchanged");
    assert.match(compactRows, /\.map-layer-kind:not\(\.has-lasso-count\)/);
    assert.match(STYLESHEET, /\.is-lasso-target \.raster-layer-name::after\s*\{[^}]*mask:/,
        "The Lasso mark stays beside the layer name even when metadata is hidden");
    assert.match(compactRows, /\.map-layer-kind[^\n]*:not\(:has\(\.visitor-layer-change\)\)/,
        "Keep Added by you and Style changed visible while details are closed");
    assert.doesNotMatch(STYLESHEET, /\.visitor-layer-change\s*>\s*span\s*\{\s*display:\s*none/,
        "Keep the full visitor label on narrow sidebars");
    assert.match(compactRows, /\.map-layer-source\s*{\s*display:\s*none/);
    assert.match(compactRows, /\.map-layer-metadata\s*{\s*\.map-layer-kind/,
        "Scope the compact rule to metadata so the Undo row keeps its removal status");
});

test("Map layers puts the visibility and sort toolbar above the scrolling list", () => {
    const layers = requireElementRange("eomap-map-layers-region");
    const toolbar = requireElementRange("map-layers-toolbar");
    const listBody = requireElementRange("eomap-map-layers-body");
    assert.ok(layers.start < toolbar.start && toolbar.end < listBody.start);
    assert.doesNotMatch(listBody.source, /class="layer-columns"|Drawing order · top layer is in front/);
    assert.doesNotMatch(MARKUP.match(/<footer class="panel-footer">.*?<\/footer>/s)[0], /map-layers-(show-all|hide-all|sort)/);
    for (const [id, text] of [
        ["map-layers-show-all", "Show all"], ["map-layers-hide-all", "Hide all"],
    ]) {
        const button = requireElementRange(id);
        assert.ok(toolbar.start < button.start && button.end < toolbar.end);
        assert.equal(countMarkupId(id), 1);
        assert.match(button.source, /type="button"/);
        assert.ok(button.source.includes(`aria-label="${text} map layers"`));
        assert.ok(button.source.includes(text) && button.source.includes("disabled"));
    }
    assert.match(toolbar.source, /id="map-layers-sort"/);
    for (const id of ["map-layers-sort", "open-map-layer-actions"]) {
        assert.match(requireElementRange(id).source, /popovertarget="map-layer-actions-menu"/);
    }
    for (const order of ["name-ascending", "name-descending", "visible-first", "layer-type"]) {
        assert.ok(requireElementRange("map-layer-sort-choices").source.includes(`value="${order}"`));
    }
});

test("Add data owns uploads, new drawings and shared layer memberships", () => {
    const layers = requireElementRange("eomap-map-layers-region");
    const annotations = requireElementRange("annotations-panel");
    const inspection = requireElementRange("map-inspection-panels");
    const header = requireElementRange("app-header");
    assert.doesNotMatch(header.source, /id="open-annotations"/);
    assert.doesNotMatch(MARKUP, /id="annotation-sessions"/);
    const shared = requireElementRange("source-shared");
    const uploads = requireElementRange("source-uploads");
    assert.match(shared.source, /id="create-shared-annotation-layer"/);
    assert.match(shared.source, /id="join-shared-annotation-layer"/);
    const membershipStyles = readFileSync(new URL("../src/annotation-sessions/style.css", import.meta.url), "utf8");
    assert.match(membershipStyles, /\.shared-layer-library-row\s*\{[^}]*flex-wrap:\s*wrap\b/,
        "membership and actions must wrap when they cannot fit beside the full name");
    assert.match(membershipStyles, /\.shared-layer-library-row strong\s*\{[^}]*overflow-wrap:\s*anywhere\b/,
        "an unbroken name must not push the action buttons off screen");
    assert.doesNotMatch(layers.source, /id="open-annotations"/);
    assert.doesNotMatch(MARKUP, /id="create-annotation-layer"/);
    assert.match(uploads.source, /id="upload-polygons"[^>]*aria-haspopup="dialog"[^>]*>Upload a file…<\/button>/);
    const drawings = requireElementRange("source-drawings");
    assert.match(drawings.source, /id="draw-private-polygon"[^>]*>New drawing layer<\/button>/);
    assert.doesNotMatch(layers.source, /id="draw-private-polygon"/);
    assert.doesNotMatch(layers.source, /Import polygons|id="(?:import-annotation-geojson|annotation-geojson-file)"/);
    assert.ok(annotations.start > inspection.start && annotations.end < inspection.end);
    for (const id of ["annotation-save-status", "annotation-panel-content"]) {
        assert.match(annotations.source, new RegExp(`id="${id}"`));
        assert.doesNotMatch(layers.source, new RegExp(`id="${id}"`));
    }
    assert.doesNotMatch(annotations.source, /<details class="annotation-help"/);
    assert.match(annotations.source, /hidden polygons, names and notes/);
    assert.match(annotations.source, /View polygons/);
    assert.doesNotMatch(MARKUP, /id="annotation-tools"/);
});

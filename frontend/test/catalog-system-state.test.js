import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  applyCatalogSystemState,
  renderScanLocations,
  synchronizeScanDisclosureState,
} from "../src/catalog-system-state.js";

test("Catalog state replaces visual classes and announces only changes", () => {
  const classNames = new Set(["is-warning"]);
  const announcementClasses = new Set(["visually-hidden"]);
  const elements = {
    disclosure: {
      classList: {
        add(...names) {
          for (const name of names) classNames.add(name);
        },
        remove(...names) {
          for (const name of names) classNames.delete(name);
        },
      },
    },
    stateText: { textContent: "Catalog: searching" },
    datasetCount: { textContent: "" },
    stateAnnouncement: {
      textContent: "",
      classList: {
        toggle(name, force) {
          if (force) announcementClasses.add(name);
          else announcementClasses.delete(name);
        },
      },
    },
  };

  applyCatalogSystemState(elements, "Catalog connected", "is-connected", "42 datasets");
  assert.equal(classNames.has("is-warning"), false);
  assert.equal(classNames.has("is-connected"), true);
  assert.equal(announcementClasses.has("visually-hidden"), true);
  assert.equal(elements.stateText.textContent, "Catalog connected");
  assert.equal(elements.datasetCount.textContent, "42 datasets");
  assert.equal(elements.stateAnnouncement.textContent, "Catalog connected · 42 datasets");

  elements.stateAnnouncement.textContent = "announcement unchanged";
  applyCatalogSystemState(elements, "Catalog connected", "is-connected", "42 datasets");
  assert.equal(elements.stateAnnouncement.textContent, "announcement unchanged");
  applyCatalogSystemState(elements, "Catalog connected", "is-connected", "1 matching dataset");
  assert.equal(elements.stateAnnouncement.textContent, "Catalog connected · 1 matching dataset");

  applyCatalogSystemState(
    elements,
    "Catalog: unavailable",
    "is-warning",
  );
  assert.equal(classNames.has("is-connected"), false);
  assert.equal(classNames.has("is-warning"), true);
  assert.equal(announcementClasses.has("visually-hidden"), false);
  assert.equal(elements.stateAnnouncement.textContent, "Catalog: unavailable");
  assert.equal(elements.datasetCount.textContent, "");

  applyCatalogSystemState(elements, "Catalog: connecting");
  assert.equal(announcementClasses.has("visually-hidden"), true);
  assert.equal(elements.stateAnnouncement.textContent, "Catalog: connecting");
});

test("search errors point to the recovery actions that are present in the Catalog", () => {
  const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const markup = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(markup, /id="catalog-search"/);
  assert.match(markup, /id="retry-catalog-page"[^>]*>Retry/);
  assert.match(markup, /id="retry-catalog-search"[^>]*>Retry search/);
  assert.match(source, /Couldn’t search the Catalog\.[\s\S]*?retrySearchButton.hidden = false/);
  assert.match(source, /Couldn’t load more results\.[\s\S]*?retryPageButton.hidden = false/);
  assert.match(source, /Search for this dataset again to check access\./);
  assert.doesNotMatch(source, /catalogSummaryElement.textContent = catalogError|load more results.*catalogError/);
});

test("Catalog scan controls use a native system-state disclosure", () => {
  const markup = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const catalogStart = markup.indexOf(
    '<details class="system-state catalog-system-state" id="system-state">',
  );
  const scanStart = markup.indexOf('<section class="scan-card"');
  const renderingStart = markup.indexOf(
    '<details class="system-state rendering-diagnostics"',
  );
  const panelContentStart = markup.indexOf('id="eomap-tools-workbench"');
  const catalogDisclosureMarkup = markup.slice(catalogStart, renderingStart);

  assert.ok(catalogStart >= 0);
  assert.ok(catalogStart < scanStart);
  assert.ok(scanStart < renderingStart);
  assert.ok(panelContentStart < markup.indexOf('<footer class="panel-footer">'));
  assert.ok(markup.indexOf('<footer class="panel-footer">') < catalogStart);
  assert.match(
    catalogDisclosureMarkup,
    /<summary>\s*<span class="status-dot" aria-hidden="true"><\/span>\s*<span id="system-state-text">Catalog:/,
  );
  assert.match(
    catalogDisclosureMarkup,
    /class="system-state-details-body catalog-system-state-body"\s*role="region"\s*aria-label="Catalog scanning controls"\s*tabindex="0"/,
  );
  assert.match(catalogDisclosureMarkup, /id="start-scan"/);
  assert.match(catalogDisclosureMarkup, />Catalog folders<\/strong>/);
  assert.match(catalogDisclosureMarkup, /id="scan-locations"/);
  assert.match(catalogDisclosureMarkup, /id="scan-status-disclosure"/);
  assert.match(catalogDisclosureMarkup, /id="scan-errors-disclosure"/);
  assert.doesNotMatch(
    markup.slice(panelContentStart, catalogStart),
    /<section class="scan-card"/,
  );
});

test("diagnostic regions retain the keyboard focus style hook", () => {
  // Source-level smoke check; browser focus behavior is checked separately.
  const styles = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  assert.match(styles, /\.system-state-details-body:focus-visible/);
});

test("A running scan reveals the outer Catalog menu only on state transition", () => {
  const elements = {
    catalogState: { open: false },
    scanStatus: { open: false },
  };

  synchronizeScanDisclosureState(elements, true, false);
  assert.equal(elements.catalogState.open, true);
  assert.equal(elements.scanStatus.open, true);

  elements.catalogState.open = false;
  elements.scanStatus.open = false;
  synchronizeScanDisclosureState(elements, true, true);
  assert.equal(elements.catalogState.open, false);
  assert.equal(elements.scanStatus.open, false);

  elements.catalogState.open = true;
  elements.scanStatus.open = true;
  synchronizeScanDisclosureState(elements, false, true);
  assert.equal(elements.catalogState.open, true);
  assert.equal(elements.scanStatus.open, false);
});

test("Catalog folders replace the loading state with configured paths", () => {
  const children = [];
  const listElement = {
    ownerDocument: {
      createElement(tagName) {
        return { tagName, textContent: "" };
      },
    },
    replaceChildren(...newChildren) {
      children.splice(0, children.length, ...newChildren);
    },
  };

  renderScanLocations(listElement, [
    "bigboi -- Z:\\bigbucket\\incoming",
    "bigboi -- Z:\\bigbucket\\archive\\2025",
  ]);

  assert.deepEqual(children, [
    { tagName: "li", textContent: "bigboi -- Z:\\bigbucket\\incoming" },
    {
      tagName: "li",
      textContent: "bigboi -- Z:\\bigbucket\\archive\\2025",
    },
  ]);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const MARKUP = readFileSync(
  new URL("../../index.html", import.meta.url),
  "utf8",
);
const STYLESHEET = readFileSync(
  new URL("../../src/style.css", import.meta.url),
  "utf8",
);

test("Compare features exposes the axes, chart style, history, exact values and explicit main-map zoom", () => {
  const comparison = MARKUP.split('<section id="vector-time-series"')[1].split('<section id="vector-feature-profile"')[0];
  for (const control of ["x-button","fields-button","x-search","field-search","x-list","field-list",
    "select-matching","points","connected","history","history-list","plots","values","find","table-body",
    "selection","label-button","label-search","label-list","reading-fields","jump-view"]) {
    assert.match(comparison, new RegExp('id="vector-time-series-' + control + '"'));
  }
  for (const [id, title] of [["x","X axis"],["fields","Y axis"],["history","Selection history"],["label","Label features by"]]) {
    assert.match(comparison, new RegExp('popovertarget="vector-time-series-' + id + '-picker"'));
    assert.match(comparison, new RegExp('id="vector-time-series-' + id + '-picker"[^>]*popover[^>]*role="dialog"[^>]*aria-label="' + title + '"'));
  }
  assert.match(comparison, /id="vector-time-series-points"[^>]+aria-pressed="true">Points</);
  assert.match(comparison, /id="vector-time-series-connected"[^>]+aria-pressed="false">Connected points</);
  assert.match(comparison, />Add matches<\/button>/);
  assert.match(comparison, /id="zoom-vector-time-series-feature"[^>]+aria-controls="map"[^>]*>Zoom to feature</);
  assert.match(comparison, /id="vector-time-series-jump-view"[^>]*>Show in table</);
  assert.doesNotMatch(comparison, />Bars<|>Stacked bars<|>Plot options<|>Filename or layer</);
  assert.match(MARKUP, /id="open-vector-time-series"[^>]+aria-controls="vector-time-series"/);
  assert.match(MARKUP, /id="open-selected-feature-details"[^>]+aria-controls="vector-feature-details-page"/);
  assert.match(MARKUP, /id="zoom-inspected-vector-feature"[^>]+aria-controls="map"[^>]*>Zoom to feature</);
  assert.match(MARKUP, /id="vector-feature-details-page"[^>]*hidden>[\s\S]*?id="vector-feature-inspector-details"/);
  assert.match(STYLESHEET, /#vector-time-series\[hidden\]/);
  assert.match(STYLESHEET, /\.series-chart-point\.is-selected/);
  const styles = readFileSync(new URL("../../src/vector/comparison.css", import.meta.url), "utf8");
  const axisChoice = styles.match(/\.comparison-axes \.comparison-choice\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(axisChoice, /white-space:\s*normal/, "long axis names and units must wrap inside the button");
  assert.match(axisChoice, /overflow-wrap:\s*anywhere/, "even a single long field name must fit");
  const cells = styles.match(/\.comparison-table :is\(th, td\)\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(cells, /overflow-wrap:\s*break-word/, "ordinary words must count toward the column width");
  assert.match(styles, /\.comparison-table :is\(th, td\) button\s*\{[^}]*max-width:\s*100%/,
    "an unbroken sortable field name must stay in its own column");
});

test("feature-field plotting has searchable, accessible series controls", () => {
  assert.match(MARKUP, /<select id="vector-feature-profile-chart-type">.*<option value="stacked">Stacked bars<\/option>/);
  for (const identifier of [
    "open-vector-feature-profile",
    "vector-feature-profile",
    "vector-feature-profile-heading",
    "vector-feature-profile-context",
    "close-vector-feature-profile",
    "previous-vector-feature-profile",
    "vector-feature-profile-position",
    "next-vector-feature-profile",
    "zoom-vector-feature-profile-feature",
    "vector-feature-profile-title-field",
    "vector-feature-profile-field-search",
    "vector-feature-profile-select-matching",
    "vector-feature-profile-clear-fields",
    "vector-feature-profile-field-list",
    "vector-feature-profile-direction",
    "vector-feature-profile-chart-type",
    "vector-feature-profile-values-button",
    "vector-feature-profile-status",
    "vector-feature-profile-chart",
    "vector-feature-profile-table",
    "vector-feature-profile-table-body",
  ]) {
    assert.match(MARKUP, new RegExp(`id="${identifier}"`));
  }
  assert.match(MARKUP, />Feature plot<\/button>/);
  assert.match(MARKUP, />Feature plot<\/h2>/);
  assert.match(MARKUP, /<select id="vector-feature-profile-chart-type">.*<option value="bar" selected>Bars<\/option>/);
  assert.match(
    MARKUP,
    /class="vector-feature-navigation vector-feature-profile-navigation"[^>]+aria-label="Features in this inspection"/,
  );
  assert.match(
    MARKUP,
    /id="zoom-vector-feature-profile-feature"[^>]+aria-controls="map"[^>]*>Zoom to feature</,
  );
  assert.doesNotMatch(MARKUP, /vector-feature-profile-action-help/);
  assert.match(
    MARKUP,
    /id="vector-time-series-action-help">Compare numeric fields\.<\/small>/,
  );
  assert.match(
    MARKUP,
    /id="open-vector-feature-profile"[^>]+aria-controls="vector-feature-profile"[^>]*>Feature plot<\/button>/,
  );
  assert.match(STYLESHEET, /#vector-feature-profile\[hidden\]/);
  assert.match(STYLESHEET, /\.immediate-action-help:hover/);
  assert.match(STYLESHEET, /\.immediate-action-help:focus-within/);
});

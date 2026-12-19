import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const STYLESHEET = readFileSync(
  new URL("../src/style.css", import.meta.url),
  "utf8",
);

test("application styling exposes shared visual state tokens", () => {
  for (const token of [
    "--font-sans:",
    "--surface-hover:",
    "--surface-selected:",
    "--focus-ring:",
    "--disabled-opacity:",
    "--elevation-panel:",
  ]) {
    assert.match(STYLESHEET, new RegExp(token));
  }
});

test("controls retain distinct interactive and accessibility states", () => {
  assert.match(STYLESHEET, /summary:focus-visible/);
  assert.match(STYLESHEET, /\.secondary-button:hover:not\(:disabled\)/);
  assert.match(STYLESHEET, /\.secondary-button:active:not\(:disabled\)/);
  assert.match(STYLESHEET, /\[aria-busy="true"\]/);
  assert.match(STYLESHEET, /\[aria-disabled="true"\]/);
  const hiddenLayerRow = STYLESHEET.match(/\.raster-layer-row\.is-hidden\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(
    hiddenLayerRow,
    /background-color:\s*color-mix\(in srgb, var\(--surface-4\) 50%, var\(--border-1\)\)/,
    "A hidden map layer has a gray background across the whole row",
  );
  assert.match(STYLESHEET, /\.catalog-result:has\(\.catalog-result-details\.is-selected\)/);
  assert.match(
    STYLESHEET,
    /\.saved-map-view-action\[hidden\]\s*\{[^}]*display:\s*none;/s,
  );
});

test("catalog rows can shrink while their action buttons wrap at compact widths", () => {
  assert.match(STYLESHEET, /\.catalog-result\s*\{[^}]*min-width:\s*0;/s);
  assert.match(STYLESHEET, /\.catalog-result-actions\s*\{[^}]*flex-wrap:\s*wrap;/s);
});

test("the polygon dropdown shrinks within the inspector and long filter summaries wrap", () => {
  assert.match(STYLESHEET, /#histogram-area-picker select\s*\{[^}]*min-width:\s*0;/);
  assert.match(STYLESHEET, /#histogram-area-picker small\s*\{[^}]*overflow-wrap:\s*anywhere;/);
});

test("map overlays and inspection surfaces retain contrast contracts", () => {
  assert.match(
    STYLESHEET,
    /\.eolab-basemap\s*\{[^}]*opacity:[^}]*filter:/s,
  );
  assert.match(
    STYLESHEET,
    /\.map-selection-footprint\s*\{[^}]*fill:[^}]*stroke:/s,
  );
  assert.match(STYLESHEET, /\.raster-histogram-bar\.is-hovered/);
  const rasterStyles = readFileSync(new URL("../src/raster/series.css", import.meta.url), "utf8");
  const resultSurface = rasterStyles.match(/\.raster-series-field\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(resultSurface, /background:\s*var\(--surface-2\)/);
  assert.doesNotMatch(resultSurface, /--(?:surface|text|border|brand|focus-ring)[\w-]*\s*:/);
});

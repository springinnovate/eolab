import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { initializeCatalogPaneControls } from "../src/catalog-pane-controller.js";
import { createLayerOverview } from "../src/catalog-inspector-view.js";
import { describeLayerSource } from "../src/map-layers/layer-stack-view.js";
import { SummaryControlDocument } from "../test-support/processing/summary-document.js";

test("Timeline previews keep provenance but only results from run history offer View run", () => {
  const document = new SummaryControlDocument();
  document.querySelector("#catalog-item-inspector").hidden = true;
  const preview = {key: "weather", label: "July rainfall", datasetKind: "raster", sourceOrigin: "catalog",
    informationItem: {id: "weather", properties: {}}, source: {kind: "runArtifact", jobId: "preview"},
    timeline: {range: {id: "preview", label: "July mean"}}};
  const result = {key: "mean", label: "Rainfall result", datasetKind: "raster", sourceOrigin: "runArtifact",
    source: {kind: "runArtifact", jobId: "run"}, group: {id: "run", label: "Mean rainfall"}};
  const layers = [preview, result], provenance = [], opened = [];
  const dependencies = {
    document, createLayerOverview, describeLayerSource, isSharedViewer: false,
    catalogPaneControls: initializeCatalogPaneControls(document, () => {}, () => {
      document.querySelector("#control-panel").inert = false;
    }),
    mapLayerController: {getRecord: key => layers.find(layer => layer.key === key), snapshots: () => layers},
    sourceActions: {describe: item => ({filename: item.id})},
    createLayerActionIcon: () => null, mapLayerStackView: {setInspectedLayer() {}}, onLayerInspectionChange() {},
    showLayerProvenance: (_section, jobId) => provenance.push(jobId),
    openProducingRun: id => opened.push(id),
  };
  const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const start = source.indexOf("    function inspectRetainedMapLayer(");
  const inspect = new Function(...Object.keys(dependencies),
    source.slice(start, source.indexOf("    catalogCopy.addEventListener", start)) + "return inspectRetainedMapLayer;"
  )(...Object.values(dependencies));
  const focus = {opener: () => null, keepFocus: true};
  const content = document.querySelector("#catalog-inspector-content");
  /** Find the command in the current overview. @return {HTMLElement|undefined} Run button when offered. */
  const findViewRunButton = () => content.querySelectorAll("button").find(button => button.textContent === "View run");
  inspect(preview, focus);
  assert.deepEqual(provenance, ["preview"]);
  assert.ok(!findViewRunButton(), "A temporary range must not open run management");
  inspect(result, focus);
  assert.deepEqual(provenance, ["preview", "run"]);
  findViewRunButton().click();
  assert.deepEqual(opened, ["run"]);
});

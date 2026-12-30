# Workbench migration

Use [DESIGN.md](../../DESIGN.md), [UI_ARCHITECTURE.md](../../UI_ARCHITECTURE.md) and the [writing guide](../ui-writing-guide.md) with the [functional parity rule](../../AGENTS.md#functional-parity-for-every-redesign-task).

The [approved interaction reference](eolab-investigation.html) uses synthetic data. Open the downloaded file locally in a browser. It illustrates the layout and sampling workflow. The [layer activation rules](../../UI_ARCHITECTURE.md#transitions) supersede the prototype’s automatic inspection on a name click. Its simulated data, limits and omissions never define eligibility or replace the production owners.

The [first slice](eolab-raster-slice.md) and [local comparison procedure](eolab-local-comparison.md) describe the pinned baseline and acceptance scenarios.

## Use the migration checklist

Filter [migration coverage](eolab-migration-coverage.csv) by **Primary stage** and **Integration status**. Stages 1–8 cover the application. X1.1 is the separate load testbench. Update the affected rows with each change. Keep the IDs, planned stages and baseline columns intact.

Read **Checks and limits** alongside the status. A verified row covers the named task. Some verified workflows still use their existing presentation. For calculations, check the inputs, values and units before marking the row verified. Keep a row pending when the central task needs data, access or an end-to-end check. Record a blocking failure and the affected path even if another input succeeds.

### Desktop review

At [11d72f40](https://github.com/springinnovate/eolab/commit/11d72f40af649f038da9f57a5df1bd1e714e5e6b) on `ui-refactor-1`, **128 of 128 application tasks** have representative checks across the revisions named in the CSV. The inventory records 44 redesigned tasks and 84 verified with their existing presentation. X1.1 is the only pending row.

| Task | Merged change | What to check |
| --- | --- | --- |
| D6.1 · [#2886](https://github.com/springinnovate/eolab/pull/2886) | Compare features | In a short window the first plot shows the observations and both axes together. |
| H3.1 · [#2887](https://github.com/springinnovate/eolab/pull/2887) | Planning | Reloading an unchanged participant link reuses its parcel layer. Personal edits stay separate. |
| F2.1 · [#2888](https://github.com/springinnovate/eolab/pull/2888) | Data tools | The diagram fits in the title bar and the first input is visible at 960 × 600. |
| B1.5 · [#2891](https://github.com/springinnovate/eolab/pull/2891) | Map layers | A single selected layer has shading and a counted Remove action. Checkmarks identify a group. |
| A3.3, B1.1 and D2.1 · [#2892](https://github.com/springinnovate/eolab/pull/2892) | Lasso features | Start Lasso on the toolbar. Use a layer name or the picker to switch targets. Each layer keeps its own selected features. |
| H4.1 · [#2895](https://github.com/springinnovate/eolab/pull/2895) and [#2900](https://github.com/springinnovate/eolab/pull/2900) | Planning | Select a parcel and save an intervention. The parcel and Save stay together. A missed pick leaves the prior parcel selected and explains the miss beside the button. |
| F2.1 · [#2896](https://github.com/springinnovate/eolab/pull/2896) | Data tools | Select part of a run name, open View runs and return through Resume tool setup or Open views. The field, selected text and scroll position return together. |
| B8.1–B8.3 · [#2897](https://github.com/springinnovate/eolab/pull/2897) | Timeline | Keep the variable, date and playback visible beside Inspect point. Use Options for Time range, Step, Speed and Save to Map layers. |
| B5.1 · [#2898](https://github.com/springinnovate/eolab/pull/2898) | Desktop dialogs | In Edit units and field names, check the layer name and changed cells together. At 960 × 600 the preview fits eight full rows. |
| C2.1 and C6.5 · [#2899](https://github.com/springinnovate/eolab/pull/2899) | Raster readings | Read the full value and unit with Timeline open. Compare the reading beside the Raster statistics locator with the CSV. |
| J5.2–J5.4 · [#2901](https://github.com/springinnovate/eolab/pull/2901) | Publish map | With one public vector and one public raster, enter a map title. Deselect the raster and check that the count drops to one. Expand Visitor access, then choose Review and publish. Only the vector should appear in the license review. Choose Back, then Cancel. |

The first five changes through [ae2d4b6f](https://github.com/springinnovate/eolab/commit/ae2d4b6f619841cfaa27089750bc7f7445736174) matched [the earlier Test build](https://github.com/springinnovate/eolab/commit/a86ee970b19f636aafb1ea8f078731c965766588). Switching between 118 restoration points and 240 basins restored each selection without another read.

The last seven changes are merged. The files at [11d72f40](https://github.com/springinnovate/eolab/commit/11d72f40af649f038da9f57a5df1bd1e714e5e6b) match [the combined Test build](https://github.com/springinnovate/eolab/commit/64bc06762a520c6d14369c78a4ceaf55c2a9fd0e). Chrome checks at 960 × 600, 1366 × 768 and 1440 × 900 used public Test data with simulated map rendering. Planning saves used an isolated database. The public license review ran on Test without publishing. Checks of replacement and protected maps used isolated responses.

### Integrated workbench checks

The [final integration review](https://github.com/springinnovate/eolab/pull/2904) used [15838362](https://github.com/springinnovate/eolab/commit/158383625aecfa0fca962fd8ed54624a587798d4) on Test. The [merge into main](https://github.com/springinnovate/eolab/pull/2905) passed CI and the production frontend build with the same file tree. The review checked workspace recovery, raster readings against a download and a public map review on Test. Draft recovery used simulated tiles. Saved-map administration and Habitat calculations used disposable data. The separate X1.1 load utility remains outside the 128 application tasks.

Two earlier observations have separate outcomes. The hourly ERA5 files had been removed from Test while their Catalog entry remained, so [#2845](https://github.com/springinnovate/eolab/issues/2845) closed without a workbench change. The [cancellation test fix](https://github.com/springinnovate/eolab/pull/2902) closed [#2876](https://github.com/springinnovate/eolab/issues/2876) by waiting for the expected progress update before cancelling.

### Stage 1–3 coverage

On the [integrated workbench](https://github.com/springinnovate/eolab/commit/15c0d3f3e4da0adcc7c1241d9538c90508a8a2a6), **18 of 18 Stage 1 tasks**, **16 of 16 Stage 2 tasks** and **13 of 13 Stage 3 tasks** passed their representative checks.

Both A5.2 access checks passed after [#2691](https://github.com/springinnovate/eolab/pull/2691) and [#2692](https://github.com/springinnovate/eolab/pull/2692). Revoking a key at the issuer and opening **Settings → Access keys** disabled **Run tool** and kept the draft. A protected GeoTIFF without a curated title appeared once under its filename, including after **Retry map**. These checks used temporary keys and simulated rendering.

### Stage 3 review

The final three checks passed in Chrome at 960 × 600 and 1440 × 900. Use these steps to repeat them.

| Rows | Check | Expected result |
| --- | --- | --- |
| C4.1 and C4.2 · [#2696](https://github.com/springinnovate/eolab/pull/2696) | Add three continuous rasters. Inspect one in 1D, then compare the other two in 2D. Hide and restore each axis, swap them, compare side by side and return to 1D. | The single-raster name and color swatch appear only in 1D. Hiding an axis pauses the comparison and keeps both choices. The ranges follow their rasters on swap. |
| B8.3 · [#2701](https://github.com/springinnovate/eolab/pull/2701) | Save a disposable observation, time range or Heat map. Remove its hidden layer, first alone and then in a mixed selection. Choose **Undo** within four seconds each time. | Saved layers use the same compact Undo row as other layers. Undo restores the original layers and visibility. |

The **Checks and limits** column identifies which results came from live CMIP6 data on Test, controlled browser responses or local calculations. For the time series, the browser submitted a 60 km sampling box to a local worker. All nine downloaded CSV rows matched the worker’s output, including the hour when the area had a valid mean but the clicked pixel had no data.

### Stage 4 review

**22 of 22 Stage 4 tasks** have passed representative checks across the reviewed builds. The [merged workbench at a6cef24c](https://github.com/springinnovate/eolab/commit/a6cef24cc8de90348ef5bb1b1e4594e24c880619) accounts for 20. The [combined preview at 4b162e09](https://github.com/springinnovate/eolab/commit/4b162e09a455f1cecdfa657962a7291a8c0cd8f8) adds the last two checks and restores keyboard focus after category import. Include [#2717](https://github.com/springinnovate/eolab/pull/2717), [#2759](https://github.com/springinnovate/eolab/pull/2759) and [#2808](https://github.com/springinnovate/eolab/pull/2808) to reproduce all three results.

| Task | How to repeat the check | Expected result |
| --- | --- | --- |
| B4.5 · Import categories | Replace categories from a CSV file and check the legend. | Focus returns to the file input. Categories named Other and No value remain distinct from the fallback entries. |
| D3.1 · Analyze selected features | Add two copies of the same layer. Choose one, summarize a field, go Back and reorder the copies. | The layer number changes with its position. The selected features stay with the chosen copy. |
| D6.1 · Compare features | Find Point 65 in the two copies and open the comparison table. | Both records show 32 and 40 years. At 960 × 600 ordinary words stay whole and wide tables scroll horizontally. |
| E4.1 · Create and join shared layers | Join from a second browser. Remove the layer and add it back both during and after Undo. | The same two contributors and polygons return. Reopening alone keeps the revision and polygon IDs. |
| E4.2 · Edit shared polygons | Save competing edits in two tabs. In **More actions**, choose **Resume sharing…** and then **Keep copy and resume**. | **Add data → Drawing layers** holds the local edits off the map. The map shows the latest shared version. Reload preserves both and the other contributor’s polygon. |

Chrome used public Test data for selections and comparisons. The tool check inspected the selected feature IDs before submission. Shared edits used isolated browser profiles with disposable PostgreSQL and controlled responses for failure cases. See **Checks and limits** for the data and revision behind each result.

### Stage 4 integration

The [merged workbench at 760e4036](https://github.com/springinnovate/eolab/commit/760e40362136b112972875158954bee59b035dc3) includes all 22 Stage 4 checks and the shared drawing corrections in [#2827](https://github.com/springinnovate/eolab/pull/2827), [#2828](https://github.com/springinnovate/eolab/pull/2828) and [#2831](https://github.com/springinnovate/eolab/pull/2831). Recovery waits for a save in progress, stays paused if the recovery bookmark fails and works when another drawing still needs a retry.

### Stage 5 review

**31 of 31 Stage 5 tasks** passed representative checks across the merged workbench and the [combined preview at 98f5c81d](https://github.com/springinnovate/eolab/commit/98f5c81d47ee541f42f781871de1c8dae9e3f5ff). The first 14 passed on earlier builds. The merged workbench includes the additional raster name and Sampling box corrections in [#2830](https://github.com/springinnovate/eolab/pull/2830) and [#2829](https://github.com/springinnovate/eolab/pull/2829). The remaining 17 checks include the finished-run dialog in [#2840](https://github.com/springinnovate/eolab/pull/2840) and the time series choices in [#2841](https://github.com/springinnovate/eolab/pull/2841).

| Task | Check | Expected result |
| --- | --- | --- |
| F1.1 · Find a tool | Find Raster calculator. Return to the map and open Data tools for selected features. | The search clears and the compatible tools keep the selection. |
| F2.1 · Resume a setup | In Downstream statistics enter an unfinished distance such as `1e`, edit the run name and return to the setup. | Run tool points to the invalid distance. Entering `1e3` sets a 1,000 m cutoff. |
| F2.2 and F2.8 · Choose a raster | Give two copies different names. Hide one, move it above the other and check the bound input. | Both names find the same Raster calculator source. The chosen dataset and number of visible copies stay the same. |
| F2.3 · Choose an area | With polygons selected and no box set, choose Sampling box in Data tools. Open Histogram and choose Sampling box. Click the map, then choose Tools → Resume tool setup. | The setup keeps the name and formula and shows the box size and center used by Run tool. |

The first-use search failure recorded for F1.1 at 808f9388 was fixed in [#2669](https://github.com/springinnovate/eolab/pull/2669). On 5f7b4565, Back restored the Raster calculator search. Opening Data tools for five selected basins cleared it and showed 13 compatible tools. Clearing an unsuccessful search kept all five basins selected. The check also covered topics, related examples and a match in the description of a simulated recipe under Other tools.

For F2.5–F2.9, Chrome submitted calculations to a local Processing worker with disposable PostgreSQL. The downloads were checked against a 100 × 100 raster and three known polygons.

For F2.4 and F2.10–F3.3, Chrome used controlled Catalog entries, real local calculations and known inputs. Checks included missing observations, valid pixel counts, catchment area, runoff volume, model weights and downloaded values. The nine environmental checks ran on the same files as 760e4036 and again with the combined frontend at 98f5c81d. The ecosystem runs used a prepared local cache. For runs and files, two isolated sessions exercised failed requests, cancellation, expiry, ownership and deletion. See **Checks and limits** for the measured results and the limits of the Test data.

### Stage 6 review

**4 of 4 Planning tasks** passed representative checks on [98f5c81d](https://github.com/springinnovate/eolab/commit/98f5c81d47ee541f42f781871de1c8dae9e3f5ff). These checks used separate owner and participant sessions with temporary PostgreSQL and controlled map data at 960 × 600 and 1440 × 900. The preview includes [#2838](https://github.com/springinnovate/eolab/pull/2838), [#2839](https://github.com/springinnovate/eolab/pull/2839) and [#2842](https://github.com/springinnovate/eolab/pull/2842).

| Task | Check | Expected result |
| --- | --- | --- |
| H1.1 · Resume editing | Change an intervention, go to Your planning tools and choose New planning tool. | Keep editing restores the change. Escape leaves Resume editing available. While edits are pending, Open scenarios uses a new tab. |
| H2.1 · Link a drawing | Choose a drawing for the area or parcels. Read the note before saving. | The note explains that people with the scenarios link can read the latest saved polygons, including those hidden by filters. |
| H3.1 · Open scenarios | Open a saved tool from a different browser. | The participant sees the latest definition. Only the owner can edit the tool. Scenarios stay private. |
| H4.1 · Assign an intervention | With Inspect point active, click a parcel. Then choose Select parcel on map and click it again. | Only the second click selects the parcel. Saving uses the named scenario and exact parcel ID. Clearing a choice differs from choosing an intervention named Unassigned. |

The [Stage 5 and 6 integration](https://github.com/springinnovate/eolab/commit/34cde49c42763b6d44be824e3f40eb9a0bf2fbfd) includes all five changes from the preview.

### Stage 7 and 8 review

| Stage | Verified | Evidence and limits |
| --- | --- | --- |
| 7 · Saving, sharing, recovery and access | **16 of 16** | [#2861](https://github.com/springinnovate/eolab/pull/2861) covers layer links, visitor settings, local data, access and recovery from conflicting edits. Tests used disposable sessions and controlled services. |
| 8 · Diagnostics and site administration | **8 of 8** | [#2875](https://github.com/springinnovate/eolab/pull/2875) adds six administration checks to the two diagnostics checks. Tests used isolated records and controlled Habitat responses. The checks left shared administrator credentials untouched and used no live Earth Engine jobs. |

## Review the production frontend

Check the [site version](https://test.ecoshard.org/healthz) before using [EOLab Test](https://test.ecoshard.org/). The earlier #2556 comparison used [2b858208](https://github.com/springinnovate/eolab/commit/2b8582088e9f7b7e9c8cf26fe2e1b1a07311779b), which has the same files as the #2556 merge. For a stable comparison pin the revision of this guide and [the baseline](https://github.com/springinnovate/eolab/commit/e8d7d7c2c6b0af4bdd2cd12b8618f65ccc9ec968) locally. The earlier [reference snapshot](https://github.com/springinnovate/eolab/commit/ff454a6e6963644ade5f6b9bcda91740a0f09bbd) preserves the agreed design and original inventory before the frontend edits.

1. Choose **Add data → Catalog** and add `test-gradient.tif`. Zoom to the layer. With details closed, click the layer name and check that no panel opens. Choose **Histogram** and click the map. Compare the blue sample with the dashed pointer preview. Choose **Sampling box** and change **Box width** by typing, moving the slider or pressing Alt while scrolling. Drag **Mid** on the visible percentile bar. The rank and estimate should update while the label stays in place.
2. Under **More actions**, duplicate the raster and rename one copy. Move between the names with ↑ and ↓. Pin the style target, change the inspected copy and check both names before editing. Choose **2D**, switch rows, swap axes and choose **Compare side by side**. A duplicate produces a diagonal in the joint plot. Two different datasets are still needed to check alignment across grids.
3. Add `test-areas.gpkg`. Click the vector name and check that the histogram still identifies the raster. Open **Layer details** from the **Map layers** header. Click another layer name, then the vector name again. Check that the highlighted row and details follow each choice. Close details. Use the vector row’s **More actions → Filter** to set **name equals Northeast**. In **Histogram**, choose **Polygon layer**. The box sample stays in effect until you choose a **Layer**. Press Esc to cancel the pending choice. Choose **Polygon layer** again, select the filtered layer and confirm one matching polygon and 16,384 sampled pixels.
4. Open **Tools → Data tools → Raster calculator**. Set `a` to the gradient, use `a * 2`, match the grid to `a` and choose **Visible map area**. Change rows while the setup is open. Confirm it stays open, then hide it. Choose **Histogram**, inspect another raster copy and edit its opacity. Choose **Open views → Raster calculator**. Confirm the source, expression, grid and area. The actual visible extent is read at submission. After running, use **Show on map**, **Download** and **View runs**.

Click a name or use ↑ and ↓ to make a layer current. Choose its swatch to edit its style. **More actions** keeps metadata, destructive actions and source-specific commands. Use the grip to drag or press Space, move with the arrows and press Space to drop or Esc to cancel. The numbered position menu is retired. Existing group semantics, full style editors, Data tools, run history and specialist panels remain in use. Some advanced settings scroll. One-dimensional comparisons retain separate samples. Two-dimensional comparisons use the same paired sample for both marginal plots.

## Evidence for issue #2555

### Chrome with live test services

The initial end-to-end checks ran on `4c8b38b3` using isolated browser profiles and the public test Catalog. The follow-up `eb010319` kept **Percentiles** open during resampling. The captures show the production build at `774b6c72`. Chrome checks covered the **Area** dropdown before sampling, in 1D and in 2D, including whole layers, filtered layers and selected polygons. A keyboard check confirmed that browsing layers and cancelling leaves the current sample intact.

- **Raster readings.** The downloaded gradient is a 512 × 512 EPSG:4326 raster spanning −4° to 4° on each axis. At longitude −0.098361318047544°, latitude 0°, hover and click returned 505. The 600 km box became 660 with Alt+scroll, 654 with the slider and 300 by typing. [Box and annotations](sampling.png) · [Paired histogram](paired.png).
- **Independent check.** Reuse the application's geodesic box ring, then rasterize it independently with Rasterio over the downloaded cells. For this 300 km sample, the histogram counted 30,276 touched cells with minimum 332, mean 505 and maximum 678. Raster statistics used 29,756 cell centers with minimum 333, mean 504.5 and maximum 676. Its summary, table and CSV agreed. These are distinct inclusion rules.
- **Appearance.** Log, Linear and Auto updated the vertical scale. Changing the palette kept matching enabled. Resizing from 300 to 580 km changed the stops from 386 / 505 / 624 to 276 / 504.5 / 733. After disabling matching, returning to 300 km kept the latter stops. The regression case checks that resampling preserves the expanded controls on that copy alone.
- **Continuity and output.** In a 1440 × 900 session the resumed formula produced a 459 × 586 GeoTIFF. All 234,496 valid cells equalled twice the corresponding original cells. The outer grid includes NoData beyond the source and requested area. The result appeared above the inputs and in the run history.
- **Vectors and persistence.** A GeoJSON upload mapped successfully. The downloaded GeoPackage contained four named polygons. At about 1.977° E, 1.977° N, two copies yielded two Northeast hits. Next, Previous, attributes and zoom were available. A reload restored both Catalog layers, the edited label and 99% opacity after opting into workspace memory. Reset followed by Undo restored both layers.
- **Limits.** A valid single-band Byte mask uploaded but adding it to the map and retrying returned HTTP 502 at `POST /api/rendering/layers` on both the earlier site (`881fa5e9`) and the redesign. [PR #2580](https://github.com/springinnovate/eolab/pull/2580) subsequently fixed this failure. See A6.2 for the successful stored and new upload checks. The original comparison did not exercise live map publication, permission changes, administrator operations or destructive run management. That comparison also omitted non-calculator model submissions, temporal inputs, data from different grids and full accessibility trials. See the checklist for later coverage.

### Chrome with replayed services

With both production builds, load copies of the gradient, individually named by month and variable, and one browser drawing. Keep raster positions 1–12 and 15–19 visible. Seventeen eligible copies give sixteen automatic cards and a notice about one omission. Open Raster histogram, Raster statistics, Features, Polygons and an unfinished calculator. Hide Catalog, Legend and row menus. Compare [baseline](baseline-48.png) and [candidate](workbench-48.png) at 100% browser zoom. Map tiles were deliberately unavailable during replay. The measurements test space and state, with zero group headings. They cannot establish performance for 100 distinct datasets.

| Browser viewport | Baseline between floating panels | Baseline rows | Candidate map | Aspect | Candidate rows | Ten arrow actions, 48 / 100 layers |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| 1366 × 768 | 558 × 736 | 16 | 754 × 700 | 1.08 | 23 | 1.57 / 2.34 s |
| 1440 × 900 | 632 × 868 | 20 | 795 × 832 | 0.96 | 28 | 1.22 / 1.75 s |
| 1920 × 1080 | 1112 × 1048 | 25 | 1202 × 1012 | 1.19 | 36 | 1.15 / 1.56 s |

The baseline map extends beneath both panels. Its full element sizes were 1334 × 736, 1408 × 868 and 1888 × 1048. The candidate dimensions are the actual Leaflet rectangle excluding the side panels, 43 px commands and 25 px status. Both measurements include small map controls, coordinate labels and transient notices. Count only rows fully inside the scroll area. Rows were 34 px and 24 px respectively. Both stack sizes produced the same geometry. The 48-layer check at `774b6c72` reproduced all three measurements. Timings at `eb010319` are single Chrome automation trials with retained results. Scientific time to a correct reading with real mixed data remains unmeasured.

At 1366 × 768 open a 1D histogram and scroll 208 px into 48 layers. Alternate between two raster rows ten times, checking the inspector name against the row at every step. Toggle visibility off and on, expand the comparison, return and resume the formula. The scroll offset, row top (151 px), map rectangle, input and expression survived. Restricted published-map responses with inspection disabled on the parent and enabled on children gave the same allowed directory actions on both builds. The candidate hid the disabled shortcuts.

### Reusing this reference

Start with the relevant inventory IDs. Check `frontend/index.html`, `frontend/src/style.css` and the composition bindings in `frontend/src/main.js` for the shell. Follow `map-inspection-controller.js` for visits, `map-layers/layer-stack-view.js` for row commands and `map-layers/style-editor.js` for copy-specific edits. Use the existing `raster/` histogram, paired and statistics views. Exercise the matching files under `frontend/test/`, including `eomap-workspace-regions.test.js` and `browser-startup.test.js`. Update the checks and limits as the next workflows are verified. Keep the original baseline, visual redesign schedule and current verification separate.

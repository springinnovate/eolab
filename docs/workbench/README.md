# Workbench migration

Use [DESIGN.md](../../DESIGN.md), [UI_ARCHITECTURE.md](../../UI_ARCHITECTURE.md) and the [writing guide](../ui-writing-guide.md) with the [functional parity rule](../../AGENTS.md#functional-parity-for-every-redesign-task).

The [approved interaction reference](eolab-investigation.html) uses synthetic data. Open the downloaded file locally in a browser. It illustrates the layout and sampling workflow. Its simulated data, limits and omissions never define eligibility or replace the production owners.

The [first slice](eolab-raster-slice.md) and [local comparison procedure](eolab-local-comparison.md) describe the pinned baseline and acceptance scenarios. Update [migration coverage](eolab-migration-coverage.csv) with each change, retaining inventory IDs and primary stages.

## Review the production frontend

Use [the sample site](https://test.ecoshard.org/) while it runs the [review build](https://github.com/springinnovate/eolab/commit/774b6c72e4ae3b044a2af3c211a7afeeb0145f2c). For a stable comparison pin this revision and [the baseline](https://github.com/springinnovate/eolab/commit/e8d7d7c2c6b0af4bdd2cd12b8618f65ccc9ec968) locally. The earlier [reference snapshot](https://github.com/springinnovate/eolab/commit/ff454a6e6963644ade5f6b9bcda91740a0f09bbd) preserves the agreed design and original inventory before the frontend edits.

1. Choose **Add data → Catalog** and add `test-gradient.tif`. Zoom to the layer. Choose **Histogram** and click the map. Compare the blue sample with the dashed pointer preview. With **Area** set to **Sampling box**, change **Box width** by typing, using the slider or pressing Alt while scrolling. Expand **Percentiles** above the style editor.
2. Under **More actions**, duplicate the raster and rename one copy. Move between the names with ↑ and ↓. Pin the style target, change the inspected copy and check both names before editing. Choose **2D**, switch rows, swap axes and choose **Compare side by side**. A duplicate produces a diagonal in the joint plot. Two different datasets are still needed to check alignment across grids.
3. Add `test-areas.gpkg`. Use the vector row’s **More actions → Filter** to set **name equals Northeast**. In **Histogram**, set **Area** to **Polygon layer**. The box sample stays in effect until you choose a **Layer**. Press Esc to cancel the pending choice. Choose the filtered layer and confirm one matching polygon and 16,384 sampled pixels.
4. Open **Tools → Data tools → Raster calculator**. Set `a` to the gradient, use `a * 2`, match the grid to `a` and choose **Visible map area**. Hide the panel, inspect a different copy and edit its opacity. Choose **Open views → Raster calculator**. Confirm the source, expression, grid and area. The actual visible extent is read at submission. After running, use **Show on map**, **Download** and **View runs**.

The layer name inspects. **More actions** keeps metadata, destructive actions and source-specific commands. Use the grip to drag or press Space, move with the arrows and press Space to drop or Esc to cancel. The numbered position menu is retired. Existing group semantics, full style editors, Data tools, run history and specialist panels remain in use. Some advanced settings scroll. One-dimensional comparisons retain separate samples. Two-dimensional comparisons use the same paired sample for both marginal plots.

## Evidence for issue #2555

The [inventory](eolab-migration-coverage.csv) keeps every original column, including the planned stage. Read **Integration status** with **Checks and limits**. Verified rows cover the named representative task. Opening a tool alone does not verify a calculation. Keep a row pending when the central task still needs data, access or an end-to-end check. Record a blocking failure and the affected path even if another input succeeds.

### Chrome with live test services

The initial end-to-end checks ran on `4c8b38b3` using isolated browser profiles and the public test Catalog. The follow-up `eb010319` kept **Percentiles** open during resampling. The captures show the production build at `774b6c72`. Chrome checks covered the **Area** dropdown before sampling, in 1D and in 2D, including whole layers, filtered layers and selected polygons. A keyboard check confirmed that browsing layers and cancelling leaves the current sample intact.

- **Raster readings.** The downloaded gradient is a 512 × 512 EPSG:4326 raster spanning −4° to 4° on each axis. At longitude −0.098361318047544°, latitude 0°, hover and click returned 505. The 600 km box became 660 with Alt+scroll, 654 with the slider and 300 by typing. [Box and annotations](sampling.png) · [Paired histogram](paired.png).
- **Independent check.** Reuse the application's geodesic box ring, then rasterize it independently with Rasterio over the downloaded cells. For this 300 km sample, the histogram counted 30,276 touched cells with minimum 332, mean 505 and maximum 678. Raster statistics used 29,756 cell centers with minimum 333, mean 504.5 and maximum 676. Its summary, table and CSV agreed. These are distinct inclusion rules.
- **Appearance.** Log, Linear and Auto updated the vertical scale. Changing the palette kept matching enabled. Resizing from 300 to 580 km changed the stops from 386 / 505 / 624 to 276 / 504.5 / 733. After disabling matching, returning to 300 km kept the latter stops. The regression case checks that resampling preserves the expanded controls on that copy alone.
- **Continuity and output.** In a 1440 × 900 session the resumed formula produced a 459 × 586 GeoTIFF. All 234,496 valid cells equalled twice the corresponding original cells. The outer grid includes NoData beyond the source and requested area. The result appeared above the inputs and in the run history.
- **Vectors and persistence.** A GeoJSON upload mapped successfully. The downloaded GeoPackage contained four named polygons. At about 1.977° E, 1.977° N, two copies yielded two Northeast hits. Next, Previous, attributes and zoom were available. A reload restored both Catalog layers, the edited label and 99% opacity after opting into workspace memory. Reset followed by Undo restored both layers.
- **Limits.** A valid single-band Byte mask uploaded but adding it to the map and retrying returned HTTP 502 at `POST /api/rendering/layers` on both the earlier site (`881fa5e9`) and the redesign. See A6.2. No live publication, permission changes, administrator operations or destructive run management. Non-calculator model submissions, temporal inputs, data from different grids and full accessibility trials remain open.

### Chrome with replayed services

With both production builds, load copies of the gradient, individually named by month and variable, and one browser drawing. Keep raster positions 1–12 and 15–19 visible. Seventeen eligible copies give sixteen automatic cards and a notice about one omission. Open Raster histogram, Raster statistics, Features, Polygons and an unfinished calculator. Hide Catalog, Legend and row menus. Compare [baseline](baseline-48.png) and [candidate](workbench-48.png) at 100% browser zoom. Map tiles were deliberately unavailable during replay. The measurements test space and state, with zero group headings. They cannot establish performance for 100 distinct datasets.

| Browser viewport | Baseline between floating panels | Baseline rows | Candidate map | Aspect | Candidate rows | Ten arrow actions, 48 / 100 layers |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| 1366 × 768 | 558 × 736 | 16 | 754 × 700 | 1.08 | 23 | 1.57 / 2.34 s |
| 1440 × 900 | 632 × 868 | 20 | 795 × 832 | 0.96 | 28 | 1.22 / 1.75 s |
| 1920 × 1080 | 1112 × 1048 | 25 | 1202 × 1012 | 1.19 | 36 | 1.15 / 1.56 s |

The baseline map extends beneath both panels. Its full element sizes were 1334 × 736, 1408 × 868 and 1888 × 1048. The candidate dimensions are the actual Leaflet rectangle excluding the side panels, 43 px commands and 25 px status. Both measurements include small map controls, coordinate labels and transient notices. Count only rows fully inside the scroll area. Rows were 34 px and 24 px respectively. Both stack sizes produced the same geometry. The 48-layer check at `774b6c72` reproduced all three measurements. Timings at `eb010319` are single Chrome automation trials with retained results. Scientific time to a correct reading with real mixed data remains unmeasured.

At 1366 × 768 scroll 208 px into 48 layers. Alternate between two rows ten times, checking the inspector name against the row at every step. Toggle visibility off and on, expand the comparison, return and resume the formula. The scroll offset, row top (151 px), map rectangle, input and expression survived. Restricted published-map responses with inspection disabled on the parent and enabled on children gave the same allowed directory actions on both builds. The candidate hid the disabled shortcuts.

### Reusing this reference

Start with the relevant inventory IDs. Check `frontend/index.html`, `frontend/src/style.css` and the composition bindings in `frontend/src/main.js` for the shell. Follow `map-inspection-controller.js` for visits, `map-layers/layer-stack-view.js` for row commands and `map-layers/style-editor.js` for copy-specific edits. Use the existing `raster/` histogram, paired and statistics views. Exercise the matching files under `frontend/test/`, including `eomap-workspace-regions.test.js` and `browser-startup.test.js`. Update the checks and limits as the next workflows are verified. Keep the original baseline, visual redesign schedule and current verification separate.

# EOLab | First production slice

Build one exploratory raster workflow in the existing frontend on a branch from [`ui-refactor-1` at `e8d7d7c2`](https://github.com/springinnovate/eolab/commit/e8d7d7c2c6b0af4bdd2cd12b8618f65ccc9ec968). Compare with a pinned checkout. Promote the reviewed code through the normal draft PR process. If it falls short, keep the baseline deployed and revise the branch.

## 1. Scope

Load continuous rasters through **Add data**. Scroll, inspect a point, sample a box, examine distributions and statistics, adjust one copy’s appearance, pan and repeat. Expand a result, return to the map and resume an unfinished setup.

- **Left** keeps the stack, row actions, ordering and direct access to the Catalog. Preserve rename, restore original name, duplicate, remove, Undo, zoom and sorting.
- **Center** keeps the Leaflet map until the user deliberately expands a result.
- **Right** shows the inspected copy, its key, histogram and statistics. Keep the full style editor, including advanced rules, accessible. Offer a legend for chosen layers on demand. Keep the key for the inspected copy accurate when editing another.
- **Top** exposes Pan map, Inspect point, Raster histogram and Raster statistics alongside the existing tool and return lists. **Bottom** carries gesture and map status.

Universal source compatibility and durable data availability remain separate engineering work. Preserve current calculations, eligibility, limits and lifetimes.

## 2. Change the presentation in place

| Treatment | Owners under `frontend/` | Change |
| --- | --- | --- |
| Replace | `index.html`, `src/style.css` | Replace competing panel geometry and persistent directory space with the five regions. Mount each control once. |
| Adapt | `src/eomap-layout-controller.js`, `src/map-inspection-controller.js`, `src/main.js` | Retain layout notifications, visits, permissions and focus return. Send routine layer inspection to the right. Keep Catalog details independently reachable. |
| Adapt | `src/map-layers/` stack, style and legend views | Keep `MapLayerStackView` scroll anchoring, reorder, keyboard and Undo behavior. Relocate the existing keyed `MapLayerStyleEditor`. |
| Adapt | `src/raster/` controls, histogram, appearance and series views | Reuse the sampling editor already moved by `main.js` between placement, histogram and statistics. Keep plotting, ranges and bin logic. |
| Retain | Map, gesture and stack owners, `raster-viewer.js`, `statistics-controller.js`, `series.js`, `analysis-api.js` | Preserve requests, cancellation, sampling, rendering and Processing. Numerical inspection remains independent of rendering. |

Start with layout and reachability, then rows and inspection, then scientific controls. Coordinate through the existing composition root. No second coordinator, prototype application, duplicate scientific path or new public contract.

## 3. Establish conventions in the slice

Apply DESIGN.md desktop scale and roles. Use 24 px compact rows for fine pointers, larger touch targets, aligned numeric values, visible focus and named pending, previous and failed states. Share small styles for rows, commands, headings and fields. Keep current row, visibility, style target, sample membership and focus distinct.

If March’s editor is open while inspecting April, label both targets. Changing March’s palette affects March alone and keeps its percentile matching setting. Opening an existing histogram preserves the current map gesture.

Follow the [layer activation rules](../../UI_ARCHITECTURE.md#transitions) for clicks and arrow keys. Open **Histogram** from the toolbar, **Style** from the layer swatch and **Layer details** from **More actions**. Reorder separately by dragging or using the focused reorder handle across groups. Space picks up or drops, arrows move and Esc cancels. Keep sorting.

## 4. Keep the rest usable

Expose the existing directory and history on demand. Include paired inspection, histogram and point controls, polygon sampling and the full Raster statistics workflow from the first slice. Use the existing editors for controls scheduled for later visual redesign. Preserve shortcuts, restricted maps, narrow layouts and access to the other tools. No permanent old/new switch.

## 5. Evaluate tests by the guarantee they protect

Run the unchanged suite first. Document each intentional change, the old guarantee and replacement evidence in the PR.

- `map-inspection-controller.test.js` can lose its initial directory requirement. Still prove tool access and that background results cannot steal the visit or focus.
- Keep `eomap-layout-controller.test.js` coverage for simultaneous Catalog and layers. Add actual browser measurements.
- Retain `raster/raster-viewer.test.js` checks for ordering, late responses and style independence. Preserve scientific, access, keyboard, cancellation and recovery assertions.

Check intentional interaction changes against the pinned baseline.

- In the layer stack, switch between a raster and a vector with the inspector closed. Verify that the map keeps its size and no tool or panel opens. Repeat with a 1D histogram open. Check the current row and the histogram subject separately. Verify the explicit commands above and return to an unfinished calculation.
- `frontend/test/map-layers/layer-stack-view.test.js:2106` expects a numbered position picker. Replace that route with drag and keyboard checks across groups. Move only the chosen duplicate, preserve focus and verify cancellation. Check that ordinary arrow navigation keeps the paired comparison open.
- `frontend/test/raster/raster-viewer.test.js:714` expects a palette change to turn off matching. Verify that the setting and percentile choices survive palette changes, the next sample uses the new colors and manual bounds still select a fixed range. Keep the checks for independent layer copies.

From `frontend/`, run `npm ci`, `npm test` and `npm run build`. Exercise the production build in a browser and run required CI checks before promotion.

## 6. Run side by side

Follow the [local comparison instructions](eolab-local-comparison.md). Each checkout uses its own Compose project, ports, browser profile and five named volumes. Share only the read-only dataset folder.

## 7. Functional parity and acceptance

Apply the **Functional parity for every redesign task** rule in AGENTS.md. Record each affected [inventory ID](eolab-migration-coverage.csv), its baseline behavior, the proposed route and return path, and observed results with the same data and permissions. Keep the working route until the replacement passes. The mockup illustrates presentation. Its omissions and synthetic limits carry no authority.

Use the same 48 layers, five activities and study area at **1366×768, 1440×900 and 1920×1080**. Record usable map dimensions, aspect ratio, overlays, complete layer rows, group headings, actions and time to a correct reading. Repeat with 100 layers. Prior mockup dimensions are comparison points.

| Workflow | Required check |
| --- | --- |
| Stack and legend · B1–B4 | Alternate nearby rasters ten times. Pan, toggle visibility, change one copy’s style and read the legend. Rename and restore a copy, zoom to it, sort, drag across groups, repeat by keyboard, cancel a move, remove and Undo. Preserve the extent except for deliberate navigation. Keep the current row and keyboard focus usable. |
| Point · C1–C2 | Hover with Pixel picker after clicking a known point. Verify the original values, units, zero and NoData. Cycle through intersecting features, read attributes and zoom to one feature. |
| Sampling · C3.1 | Resize a box around its center by slider, exact width and Alt+scroll. Confirm ordinary scroll still zooms. Compare selected polygons with all matches in a filtered polygon layer. Check the IDs, conditions and counts. |
| Histograms · C3.2–C3.3 | Move the 17th eligible visible raster across the automatic cutoff. Verify the overview, omissions and retry of one failed layer. Check annotations, copying, Linear, Log and Auto, bin width, range zoom and reset. Confirm the full filtered sample remains the denominator. |
| Paired colors · B4.2, C4 | Compare in 2D, inspect a point and swap axes. Change a palette while matching is on. Check that the new colors follow the next sample. Turn matching off on one axis and resample. Only the linked axis should update. Exit and verify the ordinary styles. |
| Raster statistics · C6 | Open from a row and from Tools with 17 eligible visible copies. Account for all 17. Test Point, Sampling box and Vector layer. Edit multiple statistics and a formula. Compare a time series, change plot options and rank rows. Check plot, table and CSV for the same sources, dates, units, exclusions and values. |
| Recovery and continuity | Delay a response, switch layers and retry a failure. Test analysis when rendering fails. Expand a result and return. Check extent, scroll, focus, draft text and submitted work. Repeat relevant checks with keyboard, text zoom, a narrow viewport and a restricted map. |

## 8. Reference for subsequent agents

Pin the accepted commit, code and test paths, fixture manifest, screenshots, measurements and limits in the PR. Give each agent the reference, owning specifications and bounded [inventory IDs](eolab-migration-coverage.csv). Reuse proven controls. Generalize only for demonstrated shared semantics.

## 9. Migration order

Each stage can span several independently reviewable issues. Retest earlier workflows at every boundary.

| Stage | Finish this work |
| --- | --- |
| 1 | Workbench and continuous raster investigation |
| 2 | Remaining navigation, search, Catalog, metadata, uploads, place search and AskEO |
| 3 | Categories, Heat map, Timeline and remaining presentation work on paired plots, advanced statistics and exports |
| 4 | Vector styling, fields, geometry, filters, selections, feature analysis, drawings and collaboration |
| 5 | Data tools, custom models, setup, runs, results, provenance and downloads |
| 6 | Planning tools, scenarios and parcel assignments |
| 7 | Settings, keys, restoration, saving, sharing, publication and editing |
| 8 | Diagnostics and authenticated administration, including Habitat preparation |

The primary stage schedules visual redesign. Every earlier stage must preserve access to existing functionality. The external load testbench remains outside the application.

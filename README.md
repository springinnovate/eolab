# EOLab

EOLab is an open-source mapping tool for environmental teams. Track rainfall through time, measure forest biomass inside a proposed corridor, or estimate how many people live downstream of a restoration site. People you share a map with can open it in their browsers and add field observations without creating an account.

[Feature tour](#feature-tour) · [Deploy EOLab](#deploy-eolab) · [AI deployment prompt](#ask-an-ai-for-deployment-help)

![A blue and pink map of Sabah beside a chart of aboveground biomass and human modification. The upper-right part of the chart is nearly empty.](docs/images/eolab-bivariate.jpg)

*Sabah, Malaysia. Few places in this 100 × 100 km sample had both high aboveground biomass and a heavy human footprint. Those places would appear in the upper-right corner of the chart.*

![A shared PACHA workshop map with a contributor’s field note attached to an outlined patch of dry forest in Bolivia.](docs/images/eolab-shared-polygons.jpg)

*PACHA workshop, Bolivia. A participant outlined a patch of dry forest that still showed damage from a 2019 fire. Anyone opening the workshop map can read the note at that spot.*

## Feature tour

[Catalog and styles](#find-datasets-and-build-a-map) · [Pixel values and histograms](#inspect-a-place-and-compare-measurements) · [Area statistics](#calculate-statistics-for-an-area) · [Feature plots and polygon summaries](#plot-attributes-and-summarize-polygons) · [Time series](#follow-observations-through-time) · [Raster clips](#clip-and-download-a-raster) · [Raster calculator](#calculate-a-raster-from-several-layers) · [Environmental models](#run-environmental-models) · [Parcel planning](#configure-a-parcel-planning-tool) · [Drawing and sharing](#draw-upload-and-share) · [Run results](#keep-the-results-of-a-run)

### Find datasets and build a map

Search the **Catalog** by place name, filename, keyword, author, paper title, or DOI when that information appears in the dataset description or its supporting-file metadata. Choose **Details** to check a source or **Add to map** to display it.

<details>
<summary>Catalog search examples</summary>

- `flood type:raster date:2020` finds rasters dated 2020 in the Catalog that match “flood”. Use `date:2020-01..2020-03` for January through March 2020.
- `category:"Coastal protection"` matches that category label. A plain word such as `coastal` searches more broadly.
- `type:vector` finds mapped features such as watersheds, `type:temporal` finds observations over time, and `type:nonspatial` finds tables and documents.

</details>

Click **+ Add data** to jump straight to catalog search. Use the source name and arrow beside it to switch between **Catalog**, **Your uploads**, and **Shared layers**. In a Catalog result, **On map** takes you to the layer. Open **Layer actions** to zoom to it, change its style, or remove it. In **Map layers**, drag the grip to change the drawing order, or click it to choose a position. The first layer draws on top. Click the pencil beside a layer name to edit it. Press **Enter** or click the check mark to save, or press **Escape** to cancel. Choose **More actions → Use source name** to restore the original name. Click a color swatch to open or close that layer’s style. Open **Catalog & rendering** at the foot of either panel to scan the Catalog or check GeoServer. Duplicate a layer to try a second style or filter and keep both views. Copy a style between compatible layers, and use the legend to show readers what the colors mean.

Click **×** at the right end of a layer’s row to remove it from the map. Click the same **×** again to dismiss the row, or choose **Undo** just to its left to restore the layer to its original drawing position.

With `EOLAB_MAPTILER_API_KEY` configured in [the environment](.env.example), enter a country, city, or street address in **Find a place** and choose a match to zoom there. To reopen it, select **Choose a tool → Find a place**.

The right panel opens at **Choose a tool**. Select an inspection or analysis to open its page. **Back** returns to the previous task and its map mode, up to ten visits. For example, after editing a polygon, use Back to resume the tool setup with your inputs. **Choose a tool** reopens the directory. **Panels** lists open work and lets you switch or close a panel. Choosing a tool marked **Open** returns to the same panel and keeps its inputs. Choose **Analyze selected features** or **Resume tool setup** to return to work in progress. Choose **Data tools** for a new calculation or **View runs** for progress and results from this browser. **Hide panel** gives the map more space. To keep panels fully visible, choose **Panel fading** and turn off **Fade panels when idle**.

<details>
<summary>Color scales, category names, and vector labels</summary>

For a vector layer, choose **Categories** or **Numeric ranges** and select an attribute. Under **No value**, turn on **Style separately** to give features with missing values their own color in the legend.

Use a color gradient for continuous measurements such as rainfall. In **Style raster**, click the gradient to add a color stop. Drag a marker to move it, or choose a value under **Color stops** to edit its value, color and opacity. **Add before** and **Add after** can extend the scale past either end. **Reset style** restores the three starting stops.

A percentile stretch reveals differences when a few extreme values dominate. To show the map through dry areas on a flood-depth layer, use **+ Exact value** and set the opacity for `0` to 0%. Use **+ Range** to highlight an interval. For categories such as land-cover classes, you can import names and colors from CSV. [See the style editor.](docs/images/eolab-dynamic-styling.jpg)

</details>

### Inspect a place and compare measurements

With the map or an inspection tool in focus, press `1` for **Inspect point**, `2` for **Raster histogram**, or `3` for **Lasso features**. Press `Esc` to return to **Pan map**. This cancels an unfinished lasso and keeps your last completed selection.

Hold the middle mouse button and drag to pan the map while keeping your current tool active. To pan with the left mouse button, press **Esc** with the map focused or choose **Esc to pan**. Choose **Inspect point** and click the map to see raster values and the first matching feature’s attributes together. Use **Next**, **Previous**, or the list to highlight another feature at the same point. The closest matching line in each layer comes first. Use **Analyze features** to open the highlighted feature’s layer with that feature selected. **Lasso features** selects features in one vector layer. Reopen a selection from **Choose a tool → Analyze selected features**, or choose **Vector layer statistics** to summarize a layer.

To show friendly field names, units, or currency in **Inspect one feature**, choose **Edit units and field names** on the vector layer card. This works even when the layer is hidden. Choose **Download prefilled CSV** to get the layer’s current settings. Keep `field` unchanged, enter friendly names in `display_name`, and save the file as UTF-8 CSV. Choose **Upload edited CSV**, review the changes, then choose **Apply to this layer**. Applying the CSV replaces the display settings for that layer view. To preview changes using a feature’s actual values, click it with **Inspect point**, then choose **Inspect one feature → Layer tools → Edit units and field names**.

To see all features matching a layer’s filter, choose **Zoom to filtered features** beside that layer in **Filtered layers** at the upper right of the map.

To select several features, choose **Lasso features**, pick a vector layer, and drag around the area you want to inspect. Cross your own line to select just the loop, or release to close the outline back to where you started. EOLab selects whole features that intersect the area and match the layer’s filters. The highlighted **Lasso active** row shows which layer you are selecting. Draw again to replace the selection, or choose **Add** or **Remove** before drawing. Use **Undo** to restore the previous set, including after changing layers. Choose **Inspect one feature** to step through the selected shapes or click one on the map. **Back** returns to the preceding task.

In **Inspect one feature**, the map highlights the active feature. **Previous** and **Next** change the highlight and attributes without moving the map. **Zoom to feature** fits the whole feature. After a point inspection, **Zoom to layer** shows the full layer. If only a location or simplified shape is available, the inspector tells you.

Choose **Raster histogram** to plot pixel values inside selected polygons or a sampling box. The tool opens on **Selected polygons** when you have polygons selected and on **Sampling box** otherwise. You can switch areas at the top of the panel. Selected polygons are combined into one histogram per raster. If a point pick includes multiple polygon layers, choose the layer to sample.

With **Sampling box**, move over the map and click to place the box. Switching back from polygons restores your last box. Drag the **Box width** slider in the task panel, enter an exact width in kilometers, or hold **Alt** and scroll over the map. You can resize the box before or after placing it. **1D** plots the distribution for each visible raster. Integer rasters show one bar per whole number for ranges of up to 64 values. Wider ranges group consecutive integers. The **Linear** and **Log** buttons above each chart change its bar heights. Choose **Statistics** to see sample values and select which ones to mark on the chart. Click a marked value to copy the unrounded number. Drag either end of the slider below a chart to zoom, drag the middle to pan, or open **Set range…** to enter exact limits. Hover over the slider or focus a handle to see the full distribution.

Turn on **Compare in 2D** to compare rasters in your sampling box or selected polygons. The first two visible continuous rasters are selected initially. Choose a different layer under **X axis** or **Y axis**, or choose **Swap X/Y**. X supplies the pixel grid. Reordering Map layers keeps your chosen pair. Larger squares show more common pairs of values.

When you can edit styles, the map combines the two rasters’ colors and temporarily hides other layers. Turn off **Compare in 2D** to restore the map. On published maps with style editing disabled, the map keeps its published colors throughout the comparison.

The X slider sits above the chart and the Y slider sits beside the bars on the right. **Hide zoom controls** keeps the selected ranges. **Reset both axes** shows the full sample again. Zoom changes the displayed counts while sample statistics, percentages and color thresholds keep their original reference.

If zeros dominate a 1D histogram, choose **Ignore zeros** under **Percentiles**. To exclude a range, choose **Ignore below** or **Ignore above** and enter a cutoff in the layer’s units. Values equal to the cutoff stay in the sample. The chart, statistics and percentiles use the included pixels. Turn on **Match map colors to percentiles** to stretch the colors without hiding excluded pixels. Choose **All values** to restore the full sample.

To sample selected polygons, open **Analyze selected features** and choose **Raster histogram**. For a categorical raster, point at a cell to read its class and code. The chart estimates hectares and percentage of valid area for each class. Missing pixels are excluded. A valid code with no class label is counted as **Unmapped**.

![A biome map on either side of the Strait of Messina, with bars showing the share of each land and marine class inside the blue sampling box.](docs/images/eolab-categorical-areas.jpg)

*In this 200 × 200 km sample around Sicily and southern Italy, intensive land use accounts for 31.5% of the area with data. Land and marine classes both count toward the total.*

### Calculate statistics for an area

Open **Raster statistics** to sample the visible raster layers. **Point** starts active. Click the map to read a pixel from each layer. Choose **Sampling box** to place a box and change its width with the slider, the kilometer field, or Alt + scroll over the map. **Vector layer** uses a polygon layer’s filter from Map layers. **Table** shows the numbers behind the plot, and **Download CSV** exports them.

For one row per polygon, run **Data tools → Statistics for each polygon**. Choose a raster and a polygon layer, apply the desired layer filter, and download the CSV. Each row has the source feature ID, valid pixel count, mean, minimum, maximum, and sum. Overlapping polygons each include their own pixels. The state column distinguishes polygons with no included cell centers from polygons containing only missing values. Rerun after changing the source selection or filter.

If you already selected polygons, choose **Raster histogram** for their combined area or **Mean raster value per polygon** for one row per polygon. **Use in a data tool** opens compatible tools with that selection as an input. Drawing a new lasso leaves the prepared tool attached to the original features.

<details>
<summary>Example formulas, thresholds, and exact statistics</summary>

Open **Choose statistics** to add a built-in measure or write a formula. For example, `mean(a)` gives the average valid value, `areaha(a > 10)` gives hectares above 10 in the raster’s units, and `pixelValue(a)` reads the last point you clicked. EOLab evaluates up to five formulas for each selected raster. Clicking a sampling box starts its exact statistics automatically. For a large box, you may see an **Estimated** value while EOLab reads the original pixels. The panel shows progress and, when it can measure the reading speed, an approximate time remaining. Moving the box or leaving Raster statistics cancels unfinished work for that box.

</details>

Use **Data tools → One statistic for the whole area** to calculate one summary value from the raster pixels in your chosen area, such as average elevation within a watershed. Selected polygons are treated as one combined area.

### Plot attributes and summarize polygons

For a whole layer, open **Vector layer statistics** and choose a layer and numeric field. To summarize a selection, pick or lasso features and choose **Analyze selected features → Summarize a field**. For a filtered layer, use **Analyze matching features** in **Vector layer statistics** to select the features that match the map filter.

After a point inspection, **Inspect one feature → Feature plot** graphs numeric fields from one feature. Its **Stacked bars** option combines checked fields that use the same units. In **Compare features**, choose an **X axis** and one or more **Y axis** fields. Each Y field gets its own plot. A numeric X axis also supports **Connected points**. Switch to **Table** to read exact measurements, including missing values.

For HydroBASINS, **Feature plot** opens a basin profile. Choose a measurement to see its range across the selected basins or the whole layer. Click the basin number to change its identifier, or switch to **Table** for exact source attributes.

Select a point or a table row, then use **Zoom to feature** beside the feature ID to fit it on the main map and continue comparing. For large selections, use **Features shown** to page through the comparison or **Plot all** to draw every feature.

In **Compare features**, use **Selection history** to revisit a map selection. In **Analyze selected features**, **Previous selection** and **Next selection** revisit selections, and **Previous** and **Next** step through features within one selection.

In **Compare features**, **Statistics** expands above its graph to compare the selection with each original layer. **Show whole-layer mean on plot** draws that reference even with Statistics closed. Whole-layer summaries include features outside the current view or filter.

![One feature selected on a South American map with 25 fields plotted in a line chart.](docs/images/eolab-series-one-feature.jpg)

*Each point comes from a different field on the same feature. The value in R2003 is lower than the value in R2000, a dip that is easy to spot when the 25 fields are plotted together.*

Use the calculator on a custom vector layer to create a numeric field. For example, `'Population' / 'Area km2'` gives population density. You can filter or style the layer using the new field and save it with the map. **Treat numeric text as numbers** accepts values stored as text. Missing inputs and division by zero produce a missing result.

Use **Data tools → Group polygons by field** to group polygons by a field such as state name. Calculate sums, means, minima, maxima, or population standard deviations for selected numeric fields, and merge each group’s outlines. Each feature's valid field value has equal weight. Choose all features or the layer’s filter. The result contains one GeoPackage feature per group. **Boundary simplification** changes the outlines while preserving the statistics; use 0 to keep detailed merged boundaries.

### Follow observations through time

Search the **Catalog** for `type:temporal` and add a layer to the map. The timeline opens at the oldest available observation for the selected variable. In **Map layers**, choose a variable and an available observation. Duplicate the layer to compare two dates or variables.

Use **Rename layer** to change the name before the date. The observation or calculated range stays visible in layer lists and tool inputs, for example **Forest cover (snapshot at 1999)** or **Forest cover (mean value, 2010–2022)**. Identical copies have a number until their names differ.

Drag the timeline to preview dates across the full series. Release to display an observation, or click the **On map** date to choose one directly. Use the arrows or **Play** to visit every observation or the first available observation of each day, month, or year. Choose **Layer** to switch between visible time layers. Choose **Hide timeline** to collapse it and **Timeline** beside **Coordinates** to reopen it. Adding a time cube or showing a hidden one also reopens the timeline.

For a cube variable with a prepared range cache, choose **Time range** in the timeline. Set both ends and choose **Sum**, **Mean**, **Minimum**, or **Maximum**. The map updates automatically when you change the dates or statistic, pan, or zoom. The timeline counts available observations including both endpoints and tells you what the map still shows while it updates. New tiles appear as they load. The result and its statistics cover the loaded area. Each pixel uses its valid observations, with equal weight for the mean. A pixel with no valid observations stays empty.

Use the eye icon in **Map layers** to hide and show a layer without losing its observation, range dates, statistic, or last completed result. Hiding the layer stops playback and cancels unfinished range calculations unless you pinned them. Showing it again loads the latest range if needed. Closing the timeline keeps the result visible. Returning to **Observation**, setting opacity to zero, or removing the layer releases the temporary preview.

Choose **Pin summary** as soon as you set a valid range. **Preparing layer…** appears while the summary finishes. You can change the timeline or move the map while you wait. The pin keeps the dates, statistic and area you chose and appears hidden in **Map layers** when ready. It stays private to this session unless you select it in **Publish map**.

Time ranges and heat maps can reuse recently calculated tiles across sessions with access to the same Catalog data. Workers using the same Processing volume share a cache of up to 10,000 calculated tiles. Tiles expire after 24 hours. When the cache fills up, it discards the least recently used tiles first. Each session keeps its own results and downloads.

Administrators can prepare a variable on a writable copy of the cube using `python -m eolab_app.prepare_cube_cache build path/to/dataset.yaml VARIABLE`. The summaries live in the cube’s observation index and travel with the cube. Run the same command with `clear` before replacing observation files in place, rebuild after the update finishes, then refresh the dataset and reopen the timeline. Changes to the observation index withdraw affected caches automatically.

![Hourly rainfall over the Atlantic and Africa, with July 1, 2026 at 06:00 UTC selected.](docs/images/eolab-temporal-map.jpg)

*Rainfall at 06:00 UTC on July 1, 2026. A band of rain crosses the tropical Atlantic toward West Africa. Choose another available hour to see how the pattern changes.*

- Use **Data tools → Map a statistic for a period** to find, for example, the highest temperature at each pixel during a month. The second map shows **Valid observations per pixel**. For compatible precipitation-rate data, **Total precipitation (mm)** estimates rainfall over the selected hours.
- **Area statistics over time** calculates a statistic across an area's valid pixels for each available observation, such as mean temperature within a watershed over time. The CSV contains one row per observation, including valid pixel counts.
- **Raster statistics** plots statistics or formulas across the dates you select. Compare an area average with a value at a clicked point, or download the plotted values as CSV. You choose the calculation dates independently of the hour displayed on the map.

For a measure such as the mean, each available observation has equal weight. Check observation counts before comparing periods with gaps.

### Clip and download a raster

In **Map layers**, open the raster’s **More actions** (•••) menu and choose **Download**. **Visible map area** uses the view you had when you opened the window. You can also choose **Entire raster**, **Sampling box** or **Selected polygons**. Choose **Prepare GeoTIFF**, then **Download GeoTIFF** when the file is ready. Downloads keep the original resolution. If the file exceeds 1 GB, use **Change area** to choose a smaller area. Reopen **Download** to find **Recent downloads**.

In **Data tools**, choose **Clip a raster**. Pick a raster and an area, such as **Visible map area**, **Sampling box** or **Selected polygons**. EOLab captures the visible map area when you choose **Run tool**. When the run finishes, download **Clipped raster** from **View runs**. The GeoTIFF keeps the source pixel size and values.

<details>
<summary>See the finished biomass clip and GeoTIFF download</summary>

![A completed clip of Sabah biomass data with its map, pixel dimensions, GeoTIFF file size, and download action.](docs/images/eolab-clip-download.jpg)

*This Sabah clip is a 15.7 MiB GeoTIFF. The team can take the selected area into desktop GIS or show it on the map.*

</details>

### Calculate a raster from several layers

In **Data tools**, choose **Raster calculator** and select rasters from **Map layers**. To reuse a result, select **View runs** and choose **Show on map** first. If `a` is last year’s biomass and `b` is this year’s, `max(0, b - a)` maps gains and sets losses to zero.

For a threshold mask, enter `a < 25`. Cells below 25 become 1, cells at or above 25 become 0, and missing cells stay NoData. Use `a >= 25` to select the other side of the cutoff.

Choose a resampling method for each input, an analysis area, and an output grid. Area functions such as `area_mean` use valid cells after resampling to that grid. A missing formula input normally gives that cell NoData. To add only the available values, use `sum_available(a, b)` as the whole formula, with one raster per term. If all inputs are missing or a calculation such as division by zero is undefined, the cell stays NoData. Choose **Run tool**, then **Show on map** or **Download** in **View runs**.

To open a downloaded calculator GeoTIFF in another application, use a reader that supports ZSTD compression.

Choose **Choose a tool → Heat map** to shade the visible map by how many rasters meet their cutoffs. **Default cutoff** uses the same percentile of each included raster’s whole-layer histogram. Open a raster to set a custom cutoff or clear its checkbox to exclude it.

At wide zoom levels, Heat map uses reduced-resolution copies stored in each raster’s pyramid when available. The cutoffs stay fixed as you zoom, but the match count can change as finer values come into view. **Inspect point** reads the original pixel, so its value can differ from the shading when you zoom out.

At each location, Heat map counts matches among the included rasters that have data there. For example, if only elevation has data and meets its cutoff, the count is one. Locations where every raster lacks data stay unshaded.

Adjust **Minimum matches** to set the fewest matches to show. Zero includes locations with data but no matches. The right end requires every included raster to match. The slider updates the shading and legend using the existing counts. Changing a cutoff updates the counts automatically. The previous result stays in color until the first new tile arrives. Pan or zoom to explore. Returning to a recent area at the same zoom can reuse its counts.

Opening **Heat map** switches the map to **Pan map**. The lasso outline and highlights disappear. Your selection is kept and does not limit the heat map to those features.

If you hide the controls, choose **Edit cutoffs** in either mode bar to reopen them. Choose **Exit heat map** to see your selection again, change data layers or use another tool. You can still drag to pan after you exit.

In heat map mode, open **Reference layers** to show or hide vectors over the shading. These switches leave the match counts unchanged. Exiting heat map mode restores each vector’s usual visibility.

### Run environmental models

**Monthly evapotranspiration** estimates the millimetres of water returned
to the atmosphere during a calendar month. In Data tools choose a study polygon
and the prepared raster for the month. Run with **Change in vegetation greenness**
set to zero for observed conditions. Try +0.1 on the same polygon and input to
explore a greener canopy under the same weather. Inspect total AET, plant
transpiration, soil evaporation and wet-canopy evaporation using **Show on map**.

From a checkout with NumPy, Rasterio and the Earth Engine Python API installed,
an operator with an authenticated Earth Engine project can prepare a KAZA month
with the [monthly input tool](scripts/prepare_monthly_aet.py), then scan the
output under the catalog's GeoTIFF root. The calculation runs offline after admission.

```sh
PYTHONPATH=src python scripts/prepare_monthly_aet.py --project YOUR_EE_PROJECT --month 2026-08 \
  --bounds 18.46 -21.47 29.41 -13.03 --output monthly-aet-inputs-2026-08.tif
```

The input is one floating-point GeoTIFF with NaN NoData, physical values, no
scale/offset and an `AET_MONTH=YYYY-MM` tag. Its six band descriptions, in order,
are `ndvi` (−1 to 1), `air_temperature_c` (−90 to 65 °C), `relative_humidity`
(0 to 1), `net_radiation_mj_m2_day` (mean net MJ/m²/day),
`optimum_temperature_c` (above 0 and up to 65 °C), and `maximum_fapar`
(above 0 and up to 1). A prepared scenario raster can replace any of these
inputs on a common grid. The default tool retains good-quality, snow-free MODIS
land observations on the native ~1 km grid. It interpolates ERA5-Land weather
and the two coarser OpenET vegetation climatologies onto that grid. Relative
humidity is estimated from monthly mean air and dew-point temperatures.
[MODIS vegetation](https://developers.google.com/earth-engine/datasets/catalog/MODIS_061_MOD13A3)
· [ERA5-Land weather](https://developers.google.com/earth-engine/datasets/catalog/ECMWF_ERA5_LAND_MONTHLY_AGGR)
· [OpenET climatologies](https://github.com/Open-ET/openet-ptjpl/blob/main/openet/ptjpl/image.py)

This monthly adaptation of PT-JPL applies vegetation, temperature and humidity
constraints to mean daily net radiation, assumes zero monthly ground heat
storage, and integrates over the actual calendar days at 2.45 MJ per mm of
water per square metre. Missing or unusable inputs are NoData. A valid cell with
zero available energy has zero AET. Using monthly means smooths short rain and
drying events. Humidity determines the wet-canopy fraction. Estimating downstream
supply also requires tracking rainfall, inundation, water storage and river flow.
[PT-JPL method](https://doi.org/10.1016/j.rse.2007.06.025)

**Runoff with more forest** takes a study polygon and storm rainfall in millimetres.
Choose a second polygon to limit the forest scenario, or keep **Entire study area**.
The tool uses 2022 satellite land cover and mapped soil drainage to estimate direct runoff under both covers.
The results show depths, volumes, the assessed area and the area converted in the scenario.
These are trial estimates for one storm. Local gauge calibration and a seasonal water balance would be
needed to assess downstream water supply. [Published soil and land-cover relationship](https://doi.org/10.1038/s41597-019-0155-x)

Operators can install the two model inputs with
`python scripts/install_storm_runoff_inputs.py <catalog-source-directory>` and run a catalog scan.
The installer verifies the published editions and requires Python 3.11 or newer.
The soil data use group D for undrained dual-group soils. [HYSOGs250m](https://doi.org/10.3334/ORNLDAAC/1566) · [Annual satellite land cover](https://cds.climate.copernicus.eu/datasets/satellite-land-cover)

**Runoff upstream of an outlet** uses the same forest scenario and a
gauge or intake point from Map contents. Filter the point layer to one location. Choose a
search distance in kilometres or enter zero to use the cell containing the point.
The model applies the storm across the whole upstream catchment. It changes eligible land
only inside the study and scenario polygons. The table reports generated runoff in m³,
assessed and converted hectares, and the distance the outlet moved. Open **Additional outputs**
to display the catchment and the requested and snapped points.

For this tool, add `--outlet-routing` to the installer command above and scan the catalog.
The two global 30 arc-second grids are HydroSHEDS v1.1 drainage direction and accumulated
upstream cells. [HydroSHEDS data, attribution and license](https://www.hydrosheds.org/products/hydrosheds)

**Trace water flow** traces flow around selected polygons. Choose
a polygon layer and an elevation raster with square cells. Turn on **Upstream**
to find cells that drain into the polygons, **Downstream** to follow paths
leaving them, or both to combine the areas. The calculation fills depressions
and traces flow within the DEM. Valid DEM cells with centres inside the
selected polygons start the trace and are excluded from the result.

Choose **Run tool**. In the completed run, **Show on map** displays the mask
and **Download** saves it as a GeoTIFF. The mask keeps the DEM grid. A value
of 1 marks traced cells and 0 marks other valid cells. Missing elevation
remains NoData.

**Downstream statistics** uses the WWF model to trace and buffer downstream flow from a starting area, then calculates a statistic from positive raster values within the resulting area. For example, sum a population raster to estimate how many people are within the downstream area of a proposed restoration site.

For **Flow starting area**, choose polygons or a raster from **Map layers**. Flow starts in valid cells greater than zero. To use your own mask, upload a single-band Byte GeoTIFF with a coordinate system, `1` for starting cells and `0` elsewhere. NoData cells are excluded.

![A teal downstream footprint near Tawau, Sabah, beside the completed run reporting a population total of 30,799.](docs/images/eolab-model-downstream-beneficiaries.jpg)

*Sabah, Malaysia. In this example, EOLab mapped the area downstream of a selected corridor and estimated that about 30,800 people were within it using LandScan 2023 population data.*

**Ecosystem condition** uses the **Ecosystem Condition** model to learn expected responses from environmental predictors at reference sites. The **Reference similarity score** ranges from 0 to 1 and is higher where observations more closely match expectations. Use **Add to map** beside the score or any **Observed minus expected** response. Positive differences mean the observation was higher than expected, and negative differences mean it was lower.

**Predictor distance to nearest reference (in standard deviations)** shows how closely a pixel’s predictors match those of a single reference pixel. Each continuous predictor has a positive distance weight, initially 1. A weight of 2 doubles its standardized difference before the model finds the nearest reference. Weights apply only to predictor distance. A categorical predictor requires an exact category match. Zero means an exact match. Use the continuous distance map to apply your own cutoff if needed. Each map is available as a 500 m Cloud Optimized GeoTIFF. [See the model inputs.](docs/images/eolab-model-habitat-condition.jpg)

<details>
<summary>Choose reference sites and prepare Ecosystem Condition inputs</summary>

Choose **Ridge** (the default), **Lasso**, **Random forest**, or **XGBoost** under **Response model family** to fit the expected responses at reference sites.

Choose **Prepared Earth Engine rasters** for a study area listed by your administrator, or supply your own predictor and observed response rasters. New fits and setup maps read locally prepared nearest-neighbor rasters. Check coverage for the chosen area and year. If inputs are missing, ask an administrator to prepare them. A completed fit offers input maps using its recorded settings. After choosing a prepared area, select **Add to map and zoom to area** to see its polygons. The layer stays in **Map layers**, where you can hide or remove it while choosing reference sites. Each prepared band has its own checkbox. Select at least one predictor and one observed response. SRTM landforms are optional. For custom rasters, leave the categorical predictor set to **None** to treat all predictors as continuous. [Original model and data sources](https://github.com/springinnovate/nhi-terrestrial-integrity-modeling)

To view an input before fitting, choose the analysis area and assessment year, then expand the predictor or observed response list. Select **Add to map** beside the band you want to inspect. You can map a band even when its checkbox is clear. The row shows progress while opening and clipping the local raster.

For reference sites, select saved polygons or a raster mask. With a Catalog raster mask, valid finite nonzero values inside the area designate reference sites. For an uploaded mask, use a single-band Byte GeoTIFF with its own coordinate system, `1` for reference sites and `0` elsewhere. NoData is excluded. The output uses the equal-area EPSG:6933 grid.

Reference sites can lie in one small area or several separated polygons. If the sites cannot support the usual five validation groups, the model can hold out fewer groups of whole 50 km blocks or use smaller patches within the reference area. The result card shows the block width and number of groups used in these cases. Accuracy farther from those sites is untested. The sites still need enough measured pixels with varying responses to fit the model.

Administrators can open **Manage cached inputs** in model setup or visit `/admin-eolab`. Choose a Catalog polygon area and year, check coverage, and prepare missing nearest-neighbor tiles. Existing original nearest tiles and matching newer tiles can serve the same run. Downloads continue after the page closes. Return to check progress, retry missing inputs, or download a preparation report. Locations without prepared data have no result, and the model needs enough usable reference sites to fit.

</details>

### Configure a parcel planning tool

Choose **Data tools → Land use → Planning** to define an area, a parcel layer, and the interventions a participant can assign. Use polygons drawn in EOLab or custom copies of Catalog polygon layers for either choice. One layer can supply both. For Catalog parcels, choose an original text or integer field with a unique, nonempty ID for each parcel. Drawn parcels have built-in IDs, so their names can repeat. The browser that created the tool can edit its configuration.

Finish or cancel any polygon in progress before saving the tool. EOLab saves the selected drawings on the site. When you reopen a tool, remembered map, or published map linked to a drawing, it loads the latest saved polygons. Each view keeps its own layer name, filters, and style. Removing a layer from the map leaves its saved drawing available.

Use **Open scenarios** beside a saved tool, or copy that link for another participant. Create a named scenario, select a parcel on the map or from the list, choose an intervention, and select **Save intervention**. Reopen the same link in the same browser to return to a private scenario. The **Saved parcel assignments** list retains decisions for parcels outside the current filter. The Planning API reference is at `/docs`. After the first scenario, the parcel dataset, ID field, and existing intervention names stay fixed. You can still add interventions or change the area and filters. Deleting a drawn parcel keeps its assignment. You can clear the assignment or undo the deletion to restore the parcel with its assignment.

### Draw, upload, and share

- **Sketch a boundary.** In **Add data**, open the menu next to **Catalog**, choose **Drawing layers**, then **New drawing layer**. Click the map to draw. Click the first point to close and save the polygon. You can change its **Polygon name** or add notes. Click the map to start another polygon, or choose **Done drawing**. **Remove from map** keeps personal drawings in **Drawing layers** on this device.
- **Edit a drawing.** In **Map layers**, open **More actions** and choose **Edit geometry**. Click one of your polygons to reshape it, then choose **Save changes**. Click an empty spot to draw a new polygon. **View polygons** opens the list. Use **Rename layer** or **Restore original name** to change the label on your map.
- **Bring a project boundary.** Under **Your uploads**, add a GeoJSON file or a GeoPackage containing one polygon layer to keep its attributes. Filter the layer to a country, watershed, or project group and use that selection for statistics or a model.
- **Download a GeoPackage layer.** In **Map layers**, open **More actions** (•••) and choose **Download**. A filtered layer shows **Download whole layer**. You get one GeoPackage with all original features and fields, up to 1 GB.
- **Share one layer.** In **Map layers**, open the layer’s **More actions** (•••) menu and choose **Share layer link**. Opening the link adds that view to the recipient’s map with its style, field filters, and selected observation. Catalog layers use the recipient’s own catalog access. Sharing a drawing saves its committed polygons on this site. If a filter uses another polygon layer, use **Publish map** to share the layers together.
- **Reshape a copy.** In **Map layers**, duplicate a GeoPackage polygon layer, choose **Edit geometry**, then click a polygon. Drag its vertices, click an edge to insert one, or hover or focus a vertex and press **Delete**. **Save changes** keeps the edited layer in your browser’s private uploads. Each save uses a file slot for seven days.
- **Collect observations together.** In **Add data**, choose **Shared layers**. Create a shared layer or join one with a join code and your name. Everyone can see saved contributions and edit their own. **Invite contributors** makes a private drawing available for collaboration. On a shared drawing, choose **Copy join code** to invite someone else. Saved drawings and their filters can also define an analysis area.
- **Publish a map.** Choose **Publish map** and enter a title and URL ending. All visitor options start on. Clear **Visitor panels and tools** to start with none, then check just the options you want. A dash means some options in a group are on. Click the dash to select the whole group. Under **Workspace panels**, you can allow visitors to upload polygon files and raster masks even with **Catalog** off. Each visitor’s uploads stay private to their browser. Select **Review and publish** to check the datasets and their licenses, then share the **Shared map link**.
- **Edit or delete a published map.** Keep the **Private edit link** safe. Anyone with it can **Save changes for everyone** at the same link or choose **Delete map** and confirm. Deleting stops both links from working and keeps shared drawings intact. Only a site administrator can restore the map at its original address.

<details>
<summary>Which files stay private, what expires, and what a download includes</summary>

This browser saves local drawings on this device. Analysis can send shapes to the server. When a Data tool uses a drawing layer, the server receives the polygons, names and notes, including ones hidden by the filter. The filter determines which features the tool uses. Running a tool does not share the drawing with other people. Sharing a layer or saving it through **Planning** creates a server copy. Anyone with a layer link, published map, or planning tool linked to a saved drawing can read all its saved polygons, including those hidden by a filter. Only the browser that created the saved drawing can edit them. A GeoJSON download includes every saved polygon in the layer.

By default, the site keeps the 1,000 newest layer links. At that limit, creating a new link expires the oldest one. Opening a link or sharing the same settings again keeps its original place in that order. If a link expires, ask the sender to share the layer again. Anyone who already added the layer keeps it on their map.

Private uploads are available to the uploading browser for seven days. **Your uploads** shows the limits for your site. The defaults are 100 files and 500 MiB per browser, including polygon files and reference masks. Uploaded GeoJSON counts toward the limit at its converted GeoPackage size.

</details>

### Keep the results of a run

Before you choose **Run tool**, edit **Run name** to preview the map layer names and download filenames. Each result keeps its own label and shares the run name and start time. Choose **Use tool name** to restore the default.

Select **View runs** to follow progress while you work. Choose **Cancel run** to stop a calculation or **Duplicate with changes** to try other inputs. To reuse a result in another tool, choose **Show on map** or **Add to map** beside that output. Hidden layers stay in the input list. Removing a layer from **Map layers** takes it out of the input list and keeps the result in your run history.

Runs are private to your browser and expire on the date shown. Download files to keep them or choose **Keep for at least 7 days from today**.

To clear your run history, choose **Delete my finished runs**. Review the count, then confirm to permanently delete those runs and their result files, including outputs shown on the map. Active runs continue.

## Deploy EOLab

Start with Docker Compose and a folder on the Docker host containing a georeferenced GeoTIFF or a GeoPackage with a map layer. Set `EOLAB_SCAN_MOUNT_PATH` to the folder’s absolute path. EOLab mounts it read-only. Set the database password, separate GeoServer admin and master passwords, and two distinct tokens for Jobs API callers and scheduler access using the formats in [.env.example](.env.example).

To adjust the upload allowance per browser, set `EOLAB_UPLOAD_OWNER_MAX_FILES` for the file count and `EOLAB_UPLOAD_OWNER_MAX_BYTES` for the total storage in bytes.

Set `EOLAB_WORKER_COUNT` to choose how many native jobs can run at once across Processing, Jobs, Catalog scans, and interactive reads. Set `EOLAB_CPUS_PER_WORKER` to the maximum number of logical CPUs each job may use. For example, `EOLAB_WORKER_COUNT=4` and `EOLAB_CPUS_PER_WORKER=2` allow four simultaneous jobs with up to two CPUs each. With this configuration, three background jobs can run while one slot stays available for interactive work, such as reading a pixel. Choose a CPU count supported by the Docker host. Workers can share CPUs with other services. GeoServer rendering and Catalog writes have separate advanced settings.

### On your computer

Copy `.env.example` to `.env` in a fresh checkout and fill in the settings above. From the repository root, start the services with the [local Compose file](docker-compose.local.yml).

```sh
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build --detach
```

Open `http://localhost:8000`.

### On Coolify

Connect this repository with the Docker Compose build pack and select [docker-compose.yml](docker-compose.yml). Enter the settings from `.env.example` in Coolify. Enable **Include Source Commit in Build** and route your HTTPS domain to the `app` service on port `8000`. Keep the other services private. [Coolify setup guide](https://coolify.io/docs/applications/builds/docker-compose)

### Check your first map

Open **Catalog & rendering**, expand the **Catalog** row, and choose **Scan folders**. When the scan finishes, find your file in the **Catalog**, choose **Add to map**, and check that the layer draws in the expected place.

### Ask an AI for deployment help

Open an AI assistant in this checkout, fill in the brackets, and paste this prompt.

```text
Help me deploy EOLab on [operating system] using [local Docker Compose or Coolify]. My data folder on the Docker host is [folder], and the site address is [localhost or domain].

Read .env.example, docker-compose.yml, and docker-compose.local.yml. Give me the settings and commands for my setup. Use placeholders for secrets and show me how to generate them on the host. Walk me through checking /healthz and displaying one of my files on the map. If either check fails, tell me which service log to inspect.
```

<details>
<summary>Upgrade an existing site</summary>

Before upgrading, [check which published maps need attention](scripts/saved-map-upgrade/). Keep the map settings and shared-layer invitations for any maps you need to republish. If you still have the original map for an old `#view=` link, publish it again to get a **Shared map link**. For the Site Condition workshop map, use the [migration command](src/eolab_app/saved_maps/migrate.py) to preserve its URL and shared drawings.

A site administrator can issue, replace, or revoke a **Private edit link** in **Published maps** at `/admin-eolab`.

If **Map layers** reports a missing drawing position after an upgrade, keep the affected browser’s site data. Reopen the same site on the previous version. In that browser, download each drawing layer as GeoJSON and save a change to the layer order before upgrading again.

Back up the Docker volumes and keep their names and the database password. Let active runs finish. Stop the old `app`, `jobs`, and `processing-worker` containers before starting replacements. Run one `processing-worker` supervisor container per site and use separate volumes for each deployment. Compose uses the old `EOLAB_PROCESSING_WORKER_COUNT` value until you set `EOLAB_WORKER_COUNT`. Previously, all Processing workers shared a two-CPU limit. Each can now use up to `EOLAB_CPUS_PER_WORKER`, so sites with several workers may use more CPU.

</details>

### Prepare data for the Catalog

#### Publish prepared Ecosystem Condition inputs

Use the installed EOLab application environment with GDAL and the pinned Habitat modeling package. To prepare all interpolation choices over an existing year’s coverage, pass the exported year’s namespace directory (the one containing geographic tile folders), the worker’s persistent cache root, and the matching assessment year. For example:

```sh
python -m scripts.prepare_habitat_variants exported-cache/YEAR_DIGEST habitat-cache --year 2018 --project PROJECT --credentials-file service-account.json
```

If only the published mosaics remain, supply the year folder’s `tiles.json` as the footprint. The command checks its recorded extent and resolution against a published mosaic. Omit `--credentials-file` to use the operator’s existing Earth Engine login.

Run once per assessment year. Only this operator preparation step needs an Earth Engine connection. It uses the existing tile footprints and resumes completed tiles. Each of the three prepared stacks stores its method settings, year and scientific configuration digest. Discrete variables keep nearest values. Point the worker at the resulting cache for interactive maps and fits.

To also publish searchable Catalog layers, run the [cache publisher](scripts/publish_habitat_cache.py) on the current scientific cache, with a separate destination on the instance’s catalog data mount. Keep the raw cache outside scanned directories.

```sh
python -m scripts.publish_habitat_cache habitat-cache catalog/condition-inputs
```

The command discovers the assessment years and writes one named Cloud Optimized
GeoTIFF per available variable and producing configuration. Titles include the year and effective method. The assessment year identifies the
model inputs; some variables use observations from other periods. Each map
covers the cached tiles, with uncached areas marked as missing. Rerun the same
command on the same extracted snapshot to resume. Use a new output folder if
the snapshot's tile coverage changes. Open **Catalog & rendering**, expand the **Catalog**
row, and choose **Scan folders**. Search the **Catalog** for the variable or
assessment year and choose **Add to map**.

#### Make a temporal layer from GeoTIFFs

Put one variable's single-band GeoTIFFs in a dedicated folder. Use Python with Rasterio, NumPy, PyYAML and Pydantic 2 to run the [stack preparation script](scripts/prepare_temporal_stack.py).

```sh
python scripts/prepare_temporal_stack.py draft rainfall/
python scripts/prepare_temporal_stack.py build rainfall/stack.yaml --check
python scripts/prepare_temporal_stack.py build rainfall/stack.yaml
```

To make dataset details searchable, add an optional `description` beside the dataset `title` in `stack.yaml`. For an existing archive, edit the same fields in `dataset.yaml` and rescan.

The first command shows dates found in filenames and acquisition or observation tags. Confirm the suggestions, choose what each raster measures, then edit `stack.yaml`. Fill in the variable ID, title and units. The draft keeps conflicting clues beside the affected file. For snapshots choose `year`, `month`, `day` or `timestamp`. For means and totals choose `calendar_year`, `calendar_month`, `calendar_day` or `explicit`. Quote dates such as `"2024"` or `"2024-06"`. Exact timestamps need a timezone. For explicit intervals use e.g. `time: {start: "2024-05-01", end: "2024-10-01"}`; the end is exclusive.

Check the edited manifest, then build it. All observations must share a north-up grid and compatible stored values, units and NoData. If a GeoTIFF declares a time operation in its CF `cell_methods` tag, it must match the manifest (`point` for snapshots, `mean` for means, or `sum` for totals). Gaps are allowed. The build publishes `catalog.sqlite` and `dataset.yaml` beside the original files and requires a filesystem supporting hard links. Both commands protect existing outputs. To add observations, prepare a complete replacement archive between calculations, retain its dataset ID and rescan. Place the complete folder under the data mount and run a Catalog scan. Choose the layer in Map layers to select dates or press **Play**.

<details>
<summary>Add dataset descriptions, citations, and supporting files</summary>

Place a `*.eolab.yaml` file beside its data to add titles, citations, categories, or supporting files to the STAC (SpatioTemporal Asset Catalog). A description can also make a nonspatial table or document searchable. Use paths relative to the description and within the data mount. Rescan after edits. Temporal datasets use a separate `dataset.yaml` to describe their observations. [Metadata examples](tests/fixtures/catalog_descriptors) · [Metadata schema](catalog/schemas/eolab-item-v1.schema.json) · [Temporal dataset example](docs/dataset-examples/dataset.yaml)

To prepare single-band rasters and their catalog descriptions together, run the [raster preparation command](scripts/prepare_rasters.py) from this checkout. Use Python 3.12 with GDAL's Python bindings, PyYAML and Pydantic 2, and put a signed-in Codex CLI on `PATH`.

```sh
python scripts/prepare_rasters.py "incoming/*.tif" -d prepared
```

Add the checkout's `scripts` directory to `PATH` to use `prepare_rasters --help` and the same arguments directly. Each missing `<output>.tif.eolab.yaml` is drafted from the original filenames, selected raster header fields and nearby provider notes. The command sends these to `codex exec` together. Put shared notes in a `README.md` or `data_dictionary.csv` beside the source rasters, or use a same-stem `.md` or `.txt` for a single raster. Review the descriptions before scanning the output folder. Rerunning fills in missing sidecars and preserves existing TIFFs and descriptions.

To give a vector layer default field labels, units or number formats, download its CSV template from the Feature inspector, edit it, and preview the import. Save the CSV beside the dataset, declare it as a local `text/csv` asset, and set `field_display_asset` to that asset's key. For a multi-layer source, an `item_overrides` entry can select a different asset or clear the common choice with `null`. Rescan and add the layer to see the defaults. Existing views keep their own settings.

Folder access declarations use `eolab-access.yaml` under `restricted_by_license/`. The root declares a recursive `admin_group` and defaults for `view`, `analyze`, `downloads` and `shared_maps`. Provider subfolders can add an `access_group`, permission overrides, provider name and license terms. Rescan after changing a declaration. Search results include guarded datasets and show their access requirements. A missing root declaration or invalid guard marks all four uses disabled. [Guard examples](tests/test_catalog_folder_access.py)

For a layer that anyone can view and analyze, set both `view` and `analyze` to `public` in its provider declaration. Omitted uses inherit the folder defaults. Set `downloads` to `key_required` for keyed original-file access. Visitors can inspect fields and use the polygons in calculations. Without download access, Lasso and selection outlines show locations for selected areas, and clicking the map returns fields and bounds.

In `/admin-eolab`, open **Catalog access keys**, choose a scanned folder group and a recipient, and issue the key. Copy the entire block and deliver it privately. Recipients can paste it into a locked catalog result and choose **Use key**, or choose **Enter access key** in the Catalog actions menu. **How to get a key** gives them a request to send to their catalog administrator.

Select **Allow Ask EOLab** when issuing a key for the adviser. Choose **No folders** for a recipient working with public data, or select a folder group to grant both permissions.

To enable the adviser, set the server's `EOLAB_OPENAI_API_KEY` secret and `EOLAB_OPENAI_MODEL` to a Responses API model that supports function calling. Set `EOLAB_ASK_DAILY_CALLS` to the site's allowance of provider requests per UTC day (default 10,000). Zero stops spending.

All browsers using the same access key share its limits. Set `EOLAB_ASK_KEY_CALLS_PER_MINUTE` for any rolling 60 seconds (default 16) and `EOLAB_ASK_KEY_DAILY_CALLS` for each UTC day (default 32). Both must be positive integers. One question can use up to eight provider requests, including follow-ups after lookups. Each attempt counts even if it fails or you cancel it. Requests blocked by a limit cost nothing. You can edit and resend the question when the limit clears.

If a browser has several keys, each request uses the oldest issued key that still grants Ask access. The lowest internal key ID breaks a tie. Reaching a limit never switches the charge to another key. Both daily limits reset at midnight UTC. The rolling minute continues across midnight.

Set `EOLAB_ASK_CONTEXT_TOKENS` to at most the model’s context window. The default is 32,768 tokens. The minimum of 12,000 leaves room for the instructions, lookup definitions and a short question. Ask reserves 2,500 tokens for output and 1,024 for provider overhead. It conservatively budgets one token per UTF-8 byte of the complete JSON request. Actual token usage and charges can differ.

Before each request, Ask drops the oldest question and answer pairs as needed, then omits optional lookup descriptions and keywords. Your conversation stays visible. If the essential information still won’t fit, Ask suggests narrowing the question without using another call.

Open **Choose a tool → Ask EOLab** to find datasets or tools while using the map. Drag the title to move the window or the lower right corner to resize it. You can also focus either control and use the arrow keys. Answers appear as they arrive. Use **Start of answer** and **End of answer** to move within a reply, or the arrows beside the answer number to switch replies. Closing the window keeps the conversation until the page is reloaded.

The adviser receives the question, recent conversation, visible layer names and a description of the selection or map extent. Choose **Add to map** to display a recommended dataset or **View in Catalog** to inspect its details. **On map** takes you to the existing layer in Map layers. To open a recommended tool, choose **Open** followed by its name.

EOLab remembers access in the same browser profile across restarts. Each visit renews it for a year. An issued key's expiration, replacement, or revocation ends its access immediately. To remove every saved key, choose **More catalog actions (•••) → Enter access key → Forget all access keys in this browser**. Sharing a map keeps your personal catalog key private.

Saved calculation results inherit the access requirements of their original datasets, including inputs from earlier runs. Viewing a summary requires analysis access. Exporting original values, such as a clipped raster, also requires download access. After a key expires or is revoked, those permissions are checked again when opening a result, preview, or download. An older result whose inputs cannot be identified must be run again.

For each catalog dataset in a shared map, **Review and publish** shows the license summary, a link to the full terms when available, and what viewers can do with that dataset. A red notice beside **Publish map** names any layers blocking publication, including hidden ones, and tells you whether to enter a catalog key or remove the layer.

When a map needs a password, confirm you have permission to share the listed datasets with anyone who has the map link and password. Set a **Map password**, then send the **Shared map link** and password to the people you choose. Keep the **Private edit link** for yourself. Viewers enter the password again after you save changes that keep the map protected.

If a dataset fails to load while you edit a protected map, check **Unavailable layers** before saving. Removing the last dataset that requires a password lets you choose **Remove password and save**. Anyone with the link can then open the remaining map, including its saved drawings.

</details>

<details>
<summary>Make large polygon layers draw faster</summary>

Use the overview script to build a GeoPackage with simpler outlines for display at regional scales. Exact calculations still use the original polygons. The input needs a spatial index and a projected coordinate system in meters. Run the script with GDAL-enabled Python, copy the new file into the data folder, and scan it. [Polygon overview script](scripts/prepare_vector_overviews.py)

```sh
python scripts/prepare_vector_overviews.py original.gpkg prepared.gpkg --layer protected_areas --tolerances 10 100 1000 5000
```

</details>

## License

EOLab uses the [Apache License 2.0](LICENSE). Color palettes for comparing two rasters come from the [ESOS-C data viewer](https://github.com/springinnovate/esos-c-dataviewer) under the [same license](https://github.com/springinnovate/esos-c-dataviewer/blob/main/LICENSE).

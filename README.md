# EOLab<a href="#deploy-eolab"><img align="right" src="docs/images/eolab-nav-deploy.svg" alt="Deploy EOLab"></a>

EOLab puts satellite observations, climate projections and environmental models on one open-source web map. Track a hurricane hour by hour, find where earthquake and landslide hazards overlap or test a reforestation plan against a 50 mm storm.

<p align="center">
  <a href="#data-catalog"><picture><source
    media="(max-width: 699px)" srcset="docs/images/eolab-nav-catalog.png" width="408"><img
    src="docs/images/eolab-nav-catalog.png" width="49%" alt="Data catalog — search results and dataset details for projected heat through 2100"></picture></a>
  <a href="#modeling-platform"><picture><source
    media="(max-width: 699px)" srcset="docs/images/eolab-nav-modeling.png" width="408"><img
    src="docs/images/eolab-nav-modeling.png" width="49%" alt="Modeling — Amazon river basins and the water models in Data tools"></picture></a>
  <br>
  <a href="#visualization-platform"><picture><source
    media="(max-width: 699px)" srcset="docs/images/eolab-nav-visualization.png" width="408"><img
    src="docs/images/eolab-nav-visualization.png" width="49%" alt="Visualization — a heat map of Nepal and the cutoffs for three raster layers"></picture></a>
  <a href="#ask-eolab"><picture><source
    media="(max-width: 699px)" srcset="docs/images/eolab-nav-ask.png" width="408"><img
    src="docs/images/eolab-nav-ask.png" width="49%" alt="Ask EOLab — the Nairobi forest restoration question and the modeled change in runoff"></picture></a>
</p>

## Data catalog

The Resilience site’s catalog includes hourly weather, climate projections through 2100 and the locations of nearly 35,000 power plants. Search by place, topic, author or DOI.

**A year of fire across Africa.** MODIS satellite observations reveal two belts of burned land flanking the Congo Basin. Each cell shows the share of observed land that burned at least once in 2024.

![EOLab’s Catalog lists fire, flood and climate datasets alongside a map of Africa with burned areas in orange and yellow.](docs/images/eolab-africa-burned-area.jpg)

**One hour or twenty years.** A time cube stacks maps of the same place in date order. Play back hourly rainfall as [Hurricane Milton](https://www.nhc.noaa.gov/archive/2024/al14/al142024.public_a.018.shtml) approaches Florida, or average 20 years of projections to map the annual chance of hurricane-force winds in the western Pacific.

<p align="center">
  <a href="docs/images/eolab-milton-rainfall.jpg"><img src="docs/images/eolab-milton-rainfall.jpg" width="405" alt="ERA5 precipitation west of Florida at 18:00 UTC on October 9, 2024. A pink rainband curls around Hurricane Milton."></a>
  <a href="docs/images/eolab-cyclone-projections.jpg"><img src="docs/images/eolab-cyclone-projections.jpg" width="405" alt="The timeline selects 2041–2060 to average the annual probability of cyclone winds reaching 64 knots under SSP2-4.5."></a>
</p>

## Modeling platform

**What would change if a forest grew back?** Model storm runoff, trace downstream flow or estimate how much water a recovering canopy would return to the atmosphere each month.

**Where does ecosystem condition differ from reference sites?** Train a random forest or XGBoost model on reference sites. Map how closely each 500 m cell matches the conditions the model predicts.

![The Data tools library shows illustrated water, ecosystem and land-use models beside river basins over a biomass map of the lower Amazon.](docs/images/eolab-data-tools.jpg)

**10.4% less runoff in a simulated 50 mm storm.** In a watershed near Nairobi, Kenya, EOLab estimated 107.2 million m³ of surface runoff under 2022 land cover and 96.0 million m³ with deciduous forest on all eligible land. Both scenarios use the same rainfall and soils. Blue marks the largest reductions. These estimates haven’t been checked against local river gauges.

![The runoff change map and model results show a reduction of 11.1 million cubic meters across the Kenyan watershed.](docs/images/eolab-kenya-runoff.jpg)

## Visualization platform

**Heat map · Nepal.** Where do earthquake hazards overlap with human activity? Red marks places at or above the 90th percentile for all three layers — ground shaking hazard, estimated frequency of earthquake-triggered landslides and human footprint. Orange marks two matches and yellow marks one.

![A red band crosses Nepal where all three layers meet the thresholds shown in the Heat map panel.](docs/images/eolab-nepal-heat-map.jpg)

**Histogram · Lower Amazon, Brazil.** Aboveground biomass averages 173 tonnes per hectare across 16,129 sampled pixels. The histogram shows two distinct peaks, one near zero and another near 280 tonnes per hectare.

![A 200 × 200 km sampling box spans the river and surrounding forest. The histogram shows the 2021 ESA Biomass CCI measurements inside it.](docs/images/eolab-amazon-biomass.jpg)

**Two rasters · Sabah, Malaysia.** Where does high forest biomass coincide with heavy human pressure? The map and the two-dimensional histogram share a color scale. The nearly empty upper-right corner shows how rarely the two coincided in this 100 × 100 km sample.

![A bivariate map pairs 2021 aboveground biomass and human footprint at each location in Sabah.](docs/images/eolab-sabah-comparison.jpg)

**Seven rasters · Dubai, United Arab Emirates.** Compare the same 35 × 35 km square across seven dates. Its mean human footprint index rose from 14.1 in 2000 to 22.8 in 2024.

![A bar chart shows the mean human footprint at four-year intervals for the square outlined on the 2024 map.](docs/images/eolab-dubai-raster-comparison.jpg)

**Two vector layers · Java, Indonesia.** A click at Semeru finds four features representing three volcanoes. Semeru appears twice, once as a point and once as a mapped footprint. Both records show 64 confirmed eruptions.

![A chart compares confirmed eruption counts for Kelud, Semeru and Tengger Caldera across volcano locations and footprints.](docs/images/eolab-java-vector-layers.jpg)

**Many features in one vector layer · Western United States.** A lasso selects 190 power plants in the WRI inventory. The chart plots capacity against commissioning year. At 852 MW, the highlighted plant has more than five times the worldwide average capacity of 163 MW.

![Selected power plants appear in yellow. A scatterplot highlights the 852 MW plant commissioned in 2003 above a dotted line showing the worldwide mean.](docs/images/eolab-power-plants.jpg)

## Ask EOLab

**“Could restoring forest near Nairobi reduce runoff from a 50 mm storm?”**

For the [Kenya runoff comparison](#modeling-platform), EOLab’s AI agent recommends the HydroBASINS watershed layer and offers to open the modeling tools. It also explains why the annual rainfall layer already on the map can’t supply a single storm’s rainfall total.

<p align="center">
  <a href="docs/images/eolab-ask-nairobi-question.png"><img src="docs/images/eolab-ask-nairobi-question.png" width="405" alt="Ask EOLab recommends a sub-basin and explains how to define where forest restoration would happen."></a>
  <a href="docs/images/eolab-ask-nairobi-tools.png"><img src="docs/images/eolab-ask-nairobi-tools.png" width="405" alt="Ask EOLab explains how to interpret the runoff difference and offers buttons to add HydroBASINS or open either runoff tool."></a>
</p>

## Deploy EOLab

We use [Coolify](https://coolify.io/docs/applications/builds/docker-compose) to run [Docker Compose](docker-compose.yml) and [Cloudflare](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/) for DNS. Fill in the brackets and paste this prompt into an AI assistant with access to the repository.

```text
Help me deploy EOLab on [host OS].
Use Coolify and Cloudflare DNS for
[domain]. My data is in [host folder].

Read docker-compose.yml and
.env.example. Mount my data read-only.
Show me how to generate passwords
and separate tokens on the host.
Keep secrets out of chat and Git.

Enable Include Source Commit in Build.
Route HTTPS only to app on port 8000.
Check /healthz. Help me scan the data
folder and verify a GeoTIFF or
GeoPackage on the map.
```

For local use, see the [Compose override](docker-compose.local.yml) and [environment settings](.env.example). Before upgrading, back up the volumes and [check published maps](scripts/saved-map-upgrade/).

## License

EOLab uses the [Apache License 2.0](LICENSE). Color palettes for comparing two rasters come from the [ESOS-C data viewer](https://github.com/springinnovate/esos-c-dataviewer) under the [same license](https://github.com/springinnovate/esos-c-dataviewer/blob/main/LICENSE).

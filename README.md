# EOLab

EOLab puts satellite observations, climate projections and environmental models on one open-source web map. Track a hurricane hour by hour, find where earthquake and landslide hazards overlap or test a reforestation plan against a 50 mm storm.

[Time cubes](#time-cubes) · [Heat maps](#heat-maps) · [Forest restoration](#forest-restoration) · [Fire and recovery](#fire-and-recovery) · [Deploy EOLab](#deploy-eolab)

![Pale channels of the lower Amazon branch through dark green forest. A square on the map selects the area plotted in the biomass histogram.](docs/images/eolab-amazon-biomass.jpg)

*Lower Amazon, Brazil. In this 200 × 200 km square, aboveground biomass averages 175 tonnes per hectare. The histogram of 16,129 sampled pixels shows two distinct peaks, one near zero and another near 280 tonnes per hectare (ESA Biomass CCI, 2021).*

## Time cubes

A time cube stacks maps of the same place in date order. Play the sequence, chart rainfall at a point or export a watershed’s temperature history as a CSV.

**One hour off Florida.** The pink arc in this ERA5 weather map shows the heaviest rain as [Hurricane Milton](https://www.nhc.noaa.gov/archive/2024/al14/al142024.public_a.018.shtml) approached the Gulf Coast on October 9, 2024.

![ERA5 precipitation at 18:00 UTC. A band of rain curves around the storm center west of Florida.](docs/images/eolab-milton-rainfall.jpg)

**Twenty years in the western Pacific.** The timeline spans 1950–2100. Here EOLab averages the projected annual chance of hurricane-force winds at each location over 2041–2060. The color scale tops out at 35% in pink (ISIMIP3b, SSP2-4.5).

![The time cube shows the projected annual chance of cyclone winds reaching 64 knots along the coasts of East and Southeast Asia. The timeline spans 1950 to 2100.](docs/images/eolab-cyclone-projections.jpg)

## Heat maps

**Where do hazards overlap with human activity?** This heat map of Nepal combines ground shaking hazard, the estimated frequency of earthquake-triggered landslides and the 2023 human footprint index. Red marks places at or above the 90th percentile on all three layers. Orange marks two matches and yellow marks one.

![A narrow red band crosses Nepal on a heat map. The panel shows the three layers and their individual thresholds.](docs/images/eolab-nepal-heat-map.jpg)

## Forest restoration

**10.4% less runoff in a 50 mm storm.** In a watershed near Nairobi, Kenya, EOLab estimated 107.2 million m³ of runoff under 2022 land cover and 96.0 million m³ with deciduous forest on all eligible land. Both scenarios use the same soils and rainfall. Blue shows the largest reductions. These estimates haven’t been checked against local river gauges.

![A map of changes in runoff depth across a Kenyan watershed beside the two modeled runoff volumes and their difference of 11.1 million cubic metres.](docs/images/eolab-kenya-runoff.jpg)

**Forest biomass and human pressure.** This bivariate map of Sabah, Malaysia, uses the same colors as the chart. The chart’s nearly empty upper-right corner shows how rarely high biomass and a large human footprint coincided in this 100 × 100 km sample in 2021.

![A two-dimensional histogram plots aboveground biomass against human footprint. Each colored square corresponds to the same combination on the map of Sabah.](docs/images/eolab-sabah-comparison.jpg)

**30,799 people downstream.** Near Tawau, Sabah, EOLab [traced flow paths from a proposed forest corridor](docs/images/eolab-model-downstream-beneficiaries.jpg) and totaled the LandScan 2023 population estimates in a buffer along those paths.

## Fire and recovery

**Central Africa, 2024.** Two belts of burned land flank the Congo Basin. Each cell shows the share of observed land that burned at least once, based on MODIS satellite data.

![A MODIS map of Africa highlights burned areas in orange and yellow north and south of the Congo Basin.](docs/images/eolab-africa-burned-area.jpg)

**PACHA workshop, Bolivia.** A participant outlined a patch of dry forest and noted that it still hadn’t recovered from a 2019 fire. Teams can share a map by link, invite people to draw on it and use those boundaries for analysis.

![A shared workshop map in Bolivia with a field observation attached to a forest patch.](docs/images/eolab-shared-polygons.jpg)

## More analyses

- **Ecosystem condition.** Train a random forest or XGBoost model on reference sites to map how closely each 500 m cell matches expected conditions.
- **Water balance.** Estimate how canopy recovery would change monthly evapotranspiration under the same weather conditions.
- **Raster calculator.** Combine satellite measurements in a formula and export the result as a GeoTIFF.
- **Parcel planning.** Compare statistics across parcels and assign restoration actions in private scenarios.
- **Ask EOLabs.** With the optional AI assistant, ask “Which datasets could help me map flood exposure?” and add a suggested layer to the map.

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

/** Present available Data tools by task and explain their results using schematic examples. */

/**
 * @typedef {{id:string, version:string, title:string, description:string}} LibraryRecipe
 * @typedef {{id:string, version:string, name:string, result:string, keywords:string, caption:string,
 *     inputs:string, output:string, brief?:string, caution?:string, related?:string}} ToolGuide
 * @typedef {{model:LibraryRecipe, guide?:ToolGuide}} ToolChoice
 */

/** Display order and examples for the installed recipe versions they describe.
 * @type {Map<string, ToolGuide[]>}
 */
const topics = new Map([
    ["Raster & polygon calculations", [
        {
            id: "raster-summary", version: "1.1.0", name: "One statistic for the whole area",
            brief: "Combine selected polygons before calculating one value for the area.",
            result: "Combine all selected polygons",
            keywords: "raster summary aggregate total statistics polygons pixels one value combine area population sum average mean",
            related: "polygon-raster-statistics",
            caption: "In this example, three adjacent polygons contain 12, 18 and 12 people. Summing the population across all three gives 42.",
            inputs: "A raster, an area and a statistic such as mean, minimum, maximum or sum.",
            output: "One summary value for your whole area. Selected polygons are combined before the statistic is calculated.",
        },
        {
            id: "polygon-raster-statistics", version: "1.0.0", name: "Statistics for each polygon",
            result: "CSV with one row per polygon",
            keywords: "table csv fields pixels zones zonal statistics summarize by feature separate area statistics each population",
            related: "raster-summary",
            caption: "Each row keeps the polygon’s ID and population total. In this example, the two polygons with 12 people each get their own row.",
            inputs: "A raster and a polygon layer. Use the layer filter to choose which polygons to include.",
            output: "A CSV with the feature ID, valid pixel count, mean, minimum, maximum and sum for each polygon. Overlapping polygons each include their own pixels.",
        },
        {
            id: "vector-summary", version: "2.0.0", name: "Group polygons by field",
            result: "Merge boundaries and summarize fields",
            keywords: "vector statistics dissolve merge region group features groups geopackage",
            caption: "Polygons of the same color share a field value. Merge them into one feature per group and calculate statistics from their attributes.",
            inputs: "A polygon layer, a field to group by and the numeric fields you want to summarize.",
            output: "A GeoPackage with one merged feature per group and statistics from the chosen fields.",
        },
        {
            id: "raster-calculator", version: "1.0.0", name: "Raster calculator",
            result: "Combine layers with a formula",
            keywords: "raster math algebra expression difference add subtract multiply divide calculate raster layers",
            caption: "Calculate a result at each pixel. For example, subtract last year’s biomass from this year’s to map the change.",
            inputs: "Raster layers from the map, an area and a formula such as b - a.",
            output: "A new GeoTIFF with the result of your formula at each pixel in the area.",
        },
        {
            id: "raster-clip", version: "1.1.0", name: "Clip a raster",
            brief: "Save a GeoTIFF with the original pixel values and grid.",
            result: "Save only the selected area as a GeoTIFF",
            keywords: "crop cut mask download smaller extract geotiff crop image pixels subset",
            caption: "The dashed box selects a piece of the raster. The smaller raster keeps the same pixel values and resolution.",
            inputs: "A raster to clip to the visible map area, a sampling box or selected polygons.",
            output: "A GeoTIFF that retains the original pixel grid and values inside your area.",
        },
    ]],
    ["Time series", [
        {
            id: "temporal-period-map", version: "1.0.0", name: "Map a statistic for a period",
            result: "One value per pixel, plus a count map",
            keywords: "weather climate daily rainfall precipitation heat map time series temperature climate maximum time period date range",
            related: "temporal-area-series",
            caption: "For example, combine daily observations into a map of the highest temperature at each pixel. A second map counts valid observations.",
            inputs: "A time series, a date range, an area and the statistic you want to map.",
            output: "Two maps show the statistic and the number of valid observations at each pixel.",
        },
        {
            id: "temporal-area-series", version: "1.0.0", name: "Area statistics over time",
            result: "CSV with one row per observation",
            keywords: "csv time series trend change table weather monthly chart temperature time trend observations",
            related: "temporal-period-map",
            caption: "Track the same area at successive dates. For example, calculate its mean temperature each day and download the values as a table.",
            inputs: "A time series, a date range, your area and a statistic such as mean temperature.",
            output: "A CSV with one row per available observation, including the area statistic and valid pixel count.",
        },
    ]],
    ["Water", [
        {
            id: "polygon-flow-area", version: "1.0.0", name: "Trace water flow",
            brief: "Use a DEM with square cells. The map excludes the starting cells.",
            result: "Upstream land and downstream paths",
            keywords: "watershed watersheds catchment hydrology drainage basins water flow river paths elevation flow direction stream",
            related: "downstream-beneficiaries",
            caption: "The blue streams converge on the selected area in gold. Follow the flow into the area, out of it, or both.",
            inputs: "Choose polygons and an elevation raster with square cells. Trace upstream, downstream or both.",
            output: "A map of the land that drains into your polygons, the paths water takes as it leaves, or both. The starting cells are excluded.",
        },
        {
            id: "invest-sdr", version: "1.0.0", name: "Sediment delivery (InVEST SDR)",
            brief: "Use the full catchment and a projected DEM with square cells and elevations in metres.",
            result: "Annual erosion, export and deposition",
            keywords: "soil loss sediment delivery ratio deposition trapping retention erosion export USLE RKLS D8 streams",
            caption: "Soil erodes on the slope. Some settles downslope in the gold area and the rest reaches the stream.",
            inputs: "Watershed polygons, a projected elevation raster with square cells and heights in metres, rainfall erosivity, soil erodibility and a cover factor. You can also supply practice and drainage rasters.",
            output: "Maps show soil loss, bare-soil erosion, sediment export, deposition from upslope, avoided erosion and avoided export in tonnes per hectare per year. Two maps show the delivery ratio and streams. Download the CSV for annual totals by watershed.",
            caution: "Include the full catchment. D8 follows one path per cell and stops at the first stream or drain. Check the stream map against local waterways. Cells without a path to a stream have no delivery estimate.",
        },
        {
            id: "storm-runoff", version: "2.0.0", name: "Runoff with more forest",
            result: "Runoff depth across your area (mm)",
            keywords: "rain trees planting reforestation restoration woodland rainfall scenario forest cover hydrology compare forest runoff land cover",
            related: "outlet-storm-runoff",
            caption: "Compare the same storm under 2022 land cover and with eligible land converted to forest.",
            inputs: "A study area and total rainfall for one storm in millimetres. Optionally, choose where to add forest within the area.",
            output: "Maps of runoff under 2022 cover, runoff with more forest and the difference in millimetres. A table summarizes the comparison.",
            caution: "The estimates describe surface runoff generated during the storm. They haven’t been checked against local gauges.",
        },
        {
            id: "outlet-storm-runoff", version: "1.0.0", name: "Runoff upstream of an outlet",
            result: "Compare runoff volumes (m³)",
            keywords: "watershed watersheds catchment river basin reforestation hydrology storm rainfall forest gauge intake outlet",
            related: "storm-runoff",
            caption: "The shaded catchment drains to the marked outlet. Compare how much runoff the storm generates with and without added forest.",
            inputs: "A study area, one gauge or intake point, storm rainfall and a search distance. You can limit where to add forest.",
            output: "A comparison of runoff generated across the upstream watershed in cubic metres, plus maps of the catchment and outlet locations.",
            caution: "Runoff generated upstream is different from the amount of water that reaches the intake. The estimates haven’t been checked against local gauges.",
        },
        {
            id: "downstream-beneficiaries", version: "5.0.0", name: "Downstream statistics",
            result: "Estimate the downstream population",
            keywords: "watershed watersheds river community people villages beneficiaries population catchment downstream totals buffer",
            related: "polygon-flow-area",
            caption: "The highlighted strip follows the river from the gold square. Summarize raster values in that strip, such as the number of people living there.",
            inputs: "A starting area, a raster such as population, a buffer distance and a statistic to calculate.",
            output: "Maps show the downstream area and the positive raster values inside it. A table gives the statistic you chose.",
        },
    ]],
    ["Ecosystems", [
        {
            id: "habitat-condition", version: "1.0.0", name: "Ecosystem condition",
            result: "Similarity to reference sites, from 0 to 1",
            keywords: "ecosystems habitats condition vegetation restoration similarity ecology reference sites",
            caption: "The points mark reference sites. Compare observed conditions with what the model predicts from these sites.",
            inputs: "An analysis area, environmental data, observed responses and reference sites.",
            output: "A score from 0 to 1 maps how closely observations match expectations. Higher scores indicate greater similarity to reference conditions.",
        },
        {
            id: "monthly-aet", version: "1.0.0", name: "Monthly evapotranspiration",
            result: "Water returned to the air by plants and soil",
            keywords: "water cycle vegetation climate weather canopy evaporation transpiration aet ndvi greenness leaf soil",
            caption: "Estimate how much water reaches the air from plants, wet leaves and soil over a calendar month.",
            inputs: "Study polygons and a prepared monthly vegetation and weather layer. You can also adjust vegetation greenness.",
            output: "Maps show total water returned to the atmosphere for the month and the contributions from plants, soil and wet leaves.",
        },
    ]],
]);

const diagrams = new URL("./tool-diagrams.svg", import.meta.url).href;

/** Group only the recipes offered by the controller. Keep description-only matches
 * after direct matches and retain the supplied title and description for other versions.
 * @param {LibraryRecipe[]} library Available recipe versions, in discovery order.
 * @param {string} search Trimmed, lowercase search text.
 * @return {Map<string, ToolChoice[]>} Nonempty groups, each holding the original recipe objects.
 */
export function groupToolChoices(library, search) {
    const groups = new Map(), mentions = [];
    const remaining = new Set(library);
    /** Place a matching recipe in its topic or the description matches.
     * @param {string} topic Visible heading.
     * @param {LibraryRecipe} model Exact installed version.
     * @param {ToolGuide} [guide] Presentation for this version.
     * @return {void}
     */
    function include(topic, model, guide) {
        const terms = [model.title, guide?.name, guide?.result, guide?.keywords];
        if (terms.join(" ").toLowerCase().includes(search) || topic.toLowerCase() === search) {
            if (!groups.has(topic)) groups.set(topic, []);
            groups.get(topic).push({model, guide});
        } else if (model.description.toLowerCase().includes(search)) {
            mentions.push({model, guide});
        }
    }
    for (const [topic, guides] of topics) {
        for (const guide of guides) {
            const model = library.find(item => item.id === guide.id && item.version === guide.version);
            if (model) {
                remaining.delete(model);
                include(topic, model, guide);
            }
        }
    }
    for (const model of remaining) include("Other tools", model);
    if (mentions.length) groups.set(groups.size ? "Also in tool descriptions" : "Found in tool descriptions", mentions);
    return groups;
}

/** Draw a tool’s schematic. The adjacent label or caption provides its accessible equivalent.
 * @param {Document} doc Owning document.
 * @param {{id:string}} guide Illustrated tool identifier in the local diagram collection.
 * @param {boolean} [large=false] Include the polygon totals legible at setup size.
 * @return {SVGSVGElement} Local vector artwork with no map or dataset access.
 */
export function toolDiagram(doc, guide, large = false) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 90 42");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "models-diagram");
    const parts = [guide.id];
    if (large && ["raster-summary", "polygon-raster-statistics"].includes(guide.id)) parts.push("totals");
    for (const part of parts) {
        const use = doc.createElementNS(ns, "use");
        use.setAttribute("href", diagrams + "#" + part);
        svg.append(use);
    }
    return svg;
}

/** Build the illustrated explanation for this installed version. The setup
 * uses the same guide for its heading, brief instruction and visible cautions.
 * @param {import("./view.js").ModelsView} ui Setup element builders.
 * @param {LibraryRecipe} model The draft's selected recipe.
 * @return {{root:HTMLElement, guide?:ToolGuide, related?:HTMLDetailsElement, alternative?:ToolGuide}} Matching guide or the installed description alone.
 */
export function buildToolIntroduction(ui, model) {
    const guides = [...topics.values()].flat();
    const guide = guides.find(item => item.id === model.id && item.version === model.version);
    const description = ui.element("p", model.description, "models-help");
    if (!guide) return {root: description};
    const root = ui.element("div", "", "models-introduction");
    const figure = ui.element("figure");
    figure.append(toolDiagram(ui.document, guide, true), ui.element("figcaption", guide.caption));
    root.append(figure, ui.element("h3", "What you’ll need"), ui.element("p", guide.inputs),
        ui.element("h3", "What you’ll get"), ui.element("p", guide.output));
    const full = ui.element("details");
    full.append(ui.element("summary", "Full tool description"), description);
    root.append(full);
    const alternative = guides.find(item => item.id === guide.related);
    if (!alternative) return {root, guide};
    const related = ui.element("details");
    related.append(ui.element("summary", "See also · " + alternative.name), toolDiagram(ui.document, alternative, true),
        ui.element("p", alternative.caption), ui.element("p", alternative.output));
    root.append(related);
    return {root, guide, related, alternative};
}

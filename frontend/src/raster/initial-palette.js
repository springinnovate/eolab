/** Choose starting colors from the measurement described by a raster's public metadata. */
import {applyRasterColorPalette, DEFAULT_RASTER_STYLE, RASTER_COLOR_PALETTES} from "./style.js";
import {getRasterDisplayName} from "./value-format.js";

// Match whole words and phrases. Keep spelling variants explicit so a short
// instrument code or an unrelated word cannot acquire a meaning by fuzzy matching.
const measurements = {
    blues: [
        "rain", "rainfall", "precipitation", "precip", "precipita", "preciptation", "precipiation", "percipitation",
        "runoff", "streamflow", "discharge", "flood", "flooding", "flooded", "inundation",
        "soil moisture", "evapotranspiration", "aet", "snow depth", "water depth", "water storage",
        "coral reef", "storm surge", "water presence", "water pr",
    ],
    greens: [
        "vegetation", "vegitation", "percent veg", "ndvi", "evi", "lai", "fpar", "leaf area", "gpp", "npp",
        "biomass", "agb", "carbon", "forest", "tree cover", "canopy", "reforestation",
        "mangrove", "mangroves", "gmw", "seagrass", "tidal marsh", "wetland", "peatland",
        "grassland", "grasslands", "cropland", "pollination", "polllination", "ecosystem condition",
        "habitat value", "nitrogen retention", "length of growing season", "number of growing seasons", "green up",
    ],
    terrain: ["elevation", "elevaton", "altitude", "dem", "srtm", "astgtm", "topography", "topographic diversity", "slope"],
    "dry-wet": ["soil wetness"],
    "yellow-red": [
        "temperature", "temprature", "temperture", "temp", "tmin", "tmax", "t2m", "tasmax", "tasmin",
        "heat", "heatwave", "wbgt", "warming", "hazard", "risk", "vulnerability", "earthquake",
        "earthquakes", "seismic", "cyclone", "human modification", "human footprint", "hfp",
        "resistance", "drought", "sed export", "n export", "soil loss", "usle",
    ],
    magma: [
        "fire", "wildfire", "burn", "burned", "burnt", "burning", "fuel load", "night lights",
        "solar radiation", "thermal radiation",
    ],
    "rust-indigo": ["wind component"],
    plum: [
        "built up", "nature access", "barriers", "downstream bene",
        "ghs built", "settlement", "gdp", "gdptot", "gini", "income", "human development", "hdi",
        "distance", "travel time", "accessibility", "costs",
    ],
};

/**
 * Identify a measurement without treating every subject mentioned as the quantity being mapped.
 * @param {string} text One name, band description or keyword.
 * @return {string|undefined} Palette name, Viridis for conflicting clues, or no match.
 */
function measurementPalette(text) {
    const words = " " + text.toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ";
    // Resolve the quantity before matching incidental subjects such as the cause of a landslide.
    if (/ (change|difference|diff|anomaly|anomalies|delta|nbsdiff|nbsdiffs|fullchange) /.test(words)) {
        return / (temperature|warming|heat|temp|tmax|tmin) /.test(words) ? "blue-yellow-red" : "rust-indigo";
    }
    if (/ (population|populaton|people|ghs pop|globpop|landscan|ppl|distance to) /.test(words)) return "plum";
    if (/ (landslides?|wetland loss|forest loss|nitrogen export|sediment export) /.test(words)) return "yellow-red";
    if (/ (coastal risk reduction|access to nature) /.test(words)) return "greens";
    if (/ (scpdsi|pdsi|spei|spi)\d* | palmer (drought severity )?index /.test(words)) return "dry-wet";
    const matches = Object.keys(measurements).filter(palette =>
        measurements[palette].some(term => words.includes(" " + term + " ")));
    return matches.length > 1 ? "viridis" : matches[0];
}

/**
 * Honor a named sidecar palette before consulting band metadata, the original
 * title, filename and keywords. A unit alone is useful only when unambiguous.
 * @param {Object} item Catalog raster or original raster descriptor.
 * @return {string} Registered palette name for the continuous style.
 */
function recommendedPalette(item) {
    const properties = item.properties;
    const metadata = properties?.["eolab:metadata"];
    const requested = metadata?.annotations?.raster_palette;
    if (typeof requested === "string" && Object.hasOwn(RASTER_COLOR_PALETTES, requested)) return requested;
    const band = item.assets?.data?.["raster:bands"]?.[0];
    const names = new Set([
        band?.description, item.source?.variable, metadata?.title ?? properties?.title?.split("/").at(-1),
        getRasterDisplayName(item),
    ]);
    for (const name of names) {
        if (!name) continue;
        const match = measurementPalette(name);
        if (match) return match;
    }
    const keywords = metadata?.keywords ?? properties?.keywords ?? [];
    const matches = new Set(keywords.map(measurementPalette).filter(Boolean));
    if (matches.size === 1) return matches.values().next().value;
    if (/^(°[CF]|deg[CF]|celsius|fahrenheit|kelvin|K)$/i.test(band?.unit)) return "yellow-red";
    return "viridis";
}

/**
 * Return a raster's starting palette and matching style, retaining any supplied range.
 * @param {Object} item Original raster descriptor, independent of any user rename.
 * @param {import("./style.js").RasterStyle} [style] Existing range shared by compatible temporal variables.
 * @return {{paletteName:string,rasterStyle:import("./style.js").RasterStyle}} Matching control and map values.
 */
export function initialRasterColors(item, style = DEFAULT_RASTER_STYLE) {
    const paletteName = recommendedPalette(item);
    return {paletteName, rasterStyle: applyRasterColorPalette(style, paletteName)};
}

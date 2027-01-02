/** Resolve the regional assessment series to authorized Catalog rasters for one year. */

export const regionalYears = Array.from({length: 27}, (_, index) => 2026 - index);

/** List expected primary assets and bands without inferring years from filenames or titles.
 * @param {number} year Assessment year selected in the draft.
 * @return {Object[]} Scientific roles, stable variable names, published IDs and default choices.
 */
export function regionalVariables(year) {
    const rows = [];
    /** Add one published series, including both seasons when stored together.
     * @param {string} id Descriptor template with a single optional YEAR position.
     * @param {number} first First assessment year offered.
     * @param {number} last Last assessment year offered.
     * @param {Object} [options] Role, initial selection, shared period and source band count.
     * @return {void}
     */
    function series(id, first, last, {predictor = false, selected = false, period = "", seasons = 1} = {}) {
        if (year < first || year > last) return;
        const descriptorId = id.replace("YEAR", String(year));
        const variable = id.replace("-YEAR", "").replace("-regional", "").replaceAll("-", "_");
        for (let band = 1; band <= seasons; band++) {
            rows.push({descriptorId, band, selected, period, seasons,
                name: seasons === 1 ? variable : `${variable}_season_${band}`,
                role: predictor ? "predictors" : "responses"});
        }
    }
    series("mod16a2-061-et-mean-rate-YEAR-regional", 2021, 2026, {predictor: true, selected: true});
    series("mod16a2-061-et-max-rate-YEAR-regional", 2021, 2026, {predictor: true});
    series("vnp64a1-002-time-since-burn-YEAR-regional", 2012, 2026, {predictor: true});
    for (const metric of ["distinct-burn-count", "estimated-burn-interval"])
        series(`vnp64a1-002-${metric}-201203-202609-regional`, 2000, 2026,
            {predictor: true, period: "Full fire record, March 2012 to September 2026. May include later burns."});
    for (const metric of ["ndvi", "evi", "nirv"])
        for (const percentile of ["p50", "p95"])
            series(`mod13q1-061-${metric}-${percentile}-YEAR-regional`, 2015, 2026, {selected: true});
    for (const percentile of ["p10", "p90"]) {
        series(`mcd15a2h-061-lai-${percentile}-YEAR-regional`, 2003, 2026);
        series(`vj215a2h-002-lai-${percentile}-YEAR-regional`, 2023, 2026);
    }
    for (const metric of ["greenup", "season-length"]) {
        series(`mcd12q2-061-${metric}-YEAR-regional`, 2001, 2025, {seasons: 2});
        series(`vnp22q2-002-${metric}-YEAR`, 2013, 2025, {seasons: 2});
    }
    series("mod17a3hgf-061-gpp-YEAR-regional", 2021, 2025);
    series("mod17a3hgf-061-npp-YEAR-regional", 2001, 2025);
    series("vj117a3gf-002-gpp-YEAR-regional", 2023, 2025);
    series("vj117a3gf-002-npp-YEAR-regional", 2018, 2025);
    series("gpw-ugpp-v1-2-0-YEAR-regional", 2000, 2025);
    series("gpw-gsvh-v1-0-0-YEAR-regional", 2000, 2025);
    series("mod44b-061-bare-cover-YEAR-regional", 2000, 2025);
    series("mod44b-061-non-tree-vegetation-YEAR-regional", 2000, 2025);
    series("ctrees-aboveground-carbon-YEAR", 2000, 2025);
    series("hansen-canopy-YEAR", 2000, 2025);
    series("brandt-chmv2-height-2026-static", 2000, 2026,
        {period: "Static canopy height. The release year does not date the imagery."});
    return rows;
}

/** Resolve a year's variables without substituting a different source on reload or duplication.
 * @param {Object[]} variables Expected inputs for this year.
 * @param {Object[]} rasters Catalog choices with analysis access and primary band metadata.
 * @param {Object[]|null} prior Existing choices for this year, or null for a new year.
 * @return {Object[]} Display rows with precise unavailability reasons and any saved choices.
 */
export function resolveRegionalVariables(variables, rasters, prior) {
    return variables.map(variable => {
        const matches = rasters.filter(raster => raster.descriptorId === variable.descriptorId);
        const previous = prior?.find(row => row.name === variable.name);
        const raster = matches.length === 1 ? matches[0] : null;
        const band = raster?.bands?.[variable.band - 1];
        const changed = previous?.selected && previous.raster && raster &&
            (previous.raster.collectionId !== raster.collectionId || previous.raster.itemId !== raster.itemId ||
             previous.band !== variable.band);
        const problem = matches.length > 1 ? "Multiple Catalog matches" : !raster ? "Missing from the Catalog" :
            changed ? "The selected source changed. Deselect it and reload to review the replacement." :
            raster.analysisRestriction || (raster.available === false ? "Analysis unavailable" :
                !band || raster.bands.length !== variable.seasons ? "Unexpected source bands" : "");
        // Keep an unavailable selection pinned to the original Item through further retries.
        const keepOriginal = problem && previous?.selected;
        return {...variable, problem, raster: keepOriginal ? previous.raster : raster,
            band: keepOriginal ? previous.band : variable.band,
            label: (raster?.label || variable.descriptorId) + (variable.seasons > 1 ? ` · Season ${variable.band}` : ""),
            details: [band?.unit === "1" ? "Unitless" : band?.unit, variable.period, problem].filter(Boolean).join(" · "),
            selected: prior ? Boolean(previous?.selected) : variable.selected && !problem,
            weight: previous?.weight ?? 1, resampling: previous?.resampling ?? "nearest"};
    });
}

/** Return selected regional rows in calculation order, followed by any user additions.
 * @param {Object} state Current Habitat stack controls.
 * @param {"predictors"|"responses"} role Scientific role in the calculation.
 * @return {Object[]} Variable rows with raster, band and resampling selection.
 */
export function habitatRows(state, role) {
    if (state.kind !== "catalog") return state[role];
    return [...(state.regionalRows ?? []).filter(row => row.role === role && row.selected), ...state[role]];
}

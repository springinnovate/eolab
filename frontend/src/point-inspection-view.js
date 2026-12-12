/** Present the raster cells and feature hits at the last explicitly inspected point. */
/** Display one captured point while raster and feature results arrive independently. */
export class PointInspectionView {
    /**
     * @param {Document} documentContext Document containing the Inspect point page.
     * @param {(sourceId:string,position:{lng:number,lat:number},index:number)=>boolean} openFeatures Open a layer's hits at the chosen match.
     * @param {(sourceId:string,position:{lng:number,lat:number},index:number)=>boolean} previewLine Highlight one line without changing selected rows.
     */
    constructor(documentContext, openFeatures, previewLine) {
        this.document = documentContext;
        this.openFeatures = openFeatures;
        this.previewLine = previewLine;
        const get = id => documentContext.querySelector("#" + id);
        this.instructions = get("point-inspection-instructions");
        this.coordinate = get("point-inspection-position");
        this.rasterGroup = get("point-raster-group");
        this.rasterStatus = get("point-raster-status");
        this.rasters = get("point-raster-results");
        this.featureGroup = get("point-feature-group");
        this.featureStatus = get("point-feature-status");
        this.features = get("point-feature-results");
        this.drawings = get("point-drawing-results");
        this.emptyVectorResult = false;
        this.position = null;
        this.rasterEnabled = false;
        this.featuresEnabled = false;
    }

    /** Show only the inspections enabled for this map.
     * @param {{rasterValues:boolean,featurePicking:boolean}} access Current visitor choices.
     * @return {void}
     */
    setAvailability({rasterValues, featurePicking}) {
        if ((this.rasterEnabled && !rasterValues) || (this.featuresEnabled && !featurePicking)) this.clear();
        this.rasterEnabled = rasterValues;
        this.featuresEnabled = featurePicking;
        this.instructions.textContent = rasterValues && featurePicking ? "Click a location on the map to read raster values and find features." :
            rasterValues ? "Click a location on the map to read raster values." :
            featurePicking ? "Click a location on the map to find features." : "Point inspection is unavailable on this map.";
        this.rasterGroup.hidden = !this.position || !rasterValues;
        this.featureGroup.hidden = !this.position || !featurePicking;
    }

    /** Release every result from the previous map or inspection permission. @return {void} */
    clear() {
        this.position = null;
        this.instructions.hidden = false;
        this.coordinate.textContent = "";
        this.coordinate.hidden = true;
        this.rasterGroup.hidden = true;
        this.featureGroup.hidden = true;
        this.rasters.replaceChildren();
        this.features.replaceChildren();
        this.drawings.replaceChildren();
        this.drawings.hidden = true;
        this.featureStatus.hidden = false;
        this.rasterStatus.textContent = "";
        this.featureStatus.textContent = "";
    }

    /** Replace both results before either reader can respond synchronously.
     * @param {{lng:number,lat:number}} position Canonical map click.
     * @param {boolean} hasFeatureLayers Whether any visible layer can be inspected for feature hits.
     * @return {void}
     */
    begin(position, hasFeatureLayers) {
        this.position = Object.freeze({lng: position.lng, lat: position.lat});
        this.instructions.hidden = true;
        this.coordinate.hidden = false;
        this.coordinate.textContent = "Latitude " + position.lat.toFixed(5) + "° · Longitude " + position.lng.toFixed(5) + "°";
        this.rasterGroup.hidden = !this.rasterEnabled;
        this.featureGroup.hidden = !this.featuresEnabled;
        this.rasters.replaceChildren();
        this.features.replaceChildren();
        this.drawings.replaceChildren();
        this.drawings.hidden = true;
        this.featureStatus.hidden = false;
        this.rasterStatus.textContent = "Reading raster values…";
        this.emptyVectorResult = !hasFeatureLayers;
        this.featureStatus.textContent = hasFeatureLayers ? "Looking for features…" : "No visible feature layers.";
    }

    /** Display a progressive original-raster read only at its own clicked point.
     * @param {Readonly<import("./raster/categorical-presentation.js").RasterPixelPresentationSnapshot>|null} snapshot Prepared raster readouts and individual outcomes.
     * @return {void}
     */
    setRasterSample(snapshot) {
        if (!this.rasterEnabled || !this.position) return;
        if (snapshot && (snapshot.position.longitude !== this.position.lng || snapshot.position.latitude !== this.position.lat)) return;
        const samples = snapshot?.samples ?? [];
        this.rasters.classList.toggle("point-single-raster", samples.length === 1);
        this.rasterStatus.textContent = !samples.length ? "No raster values available at this point." :
            snapshot.omittedCount ? "Showing the first " + samples.length + " raster layers. " + snapshot.omittedCount + " more omitted." : "";
        this.rasters.replaceChildren(...samples.map(sample => {
            const row = this.document.createElement("li"), label = this.document.createElement("span"), value = this.document.createElement("strong");
            label.className = "point-source-label";
            value.className = "point-result-value";
            label.textContent = sample.label;
            if (sample.state === "value") {
                value.textContent = sample.displayValue;
            } else {
                value.textContent = ({loading: "Reading…", nodata: "NoData", outside: "Outside raster", error: sample.errorMessage || "Read failed"})[sample.state];
            }
            row.append(label, value);
            return row;
        }));
    }

    /** Display drawing hits independently of slower catalog feature reads at the same point.
     * @param {{lng:number,lat:number}} position Map click owning the returned drawings.
     * @param {Array<{name:string,layerName:string,open:()=>void}>} hits Current polygon names and links to their details.
     * @return {void}
     */
    setDrawingHits(position, hits) {
        if (!this.featuresEnabled || !this.position || position.lng !== this.position.lng || position.lat !== this.position.lat) return;
        this.drawings.replaceChildren(...hits.map(({name, layerName, open}) => {
            const row = this.document.createElement("li");
            const label = this.document.createElement("span");
            const action = this.document.createElement("button");
            label.textContent = name + " · " + layerName;
            action.type = "button";
            action.textContent = "View polygon";
            action.setAttribute("aria-label", "View " + name + " in " + layerName);
            action.addEventListener("click", open);
            row.append(label, action);
            return row;
        }));
        this.drawings.hidden = !hits.length;
        this.featureStatus.hidden = this.emptyVectorResult && hits.length > 0;
    }

    /** Show the point's matches by layer and let the user highlight alternatives at line crossings.
     * @param {import("./vector/inspection-observation.js").VectorInspectionSample} sample Original feature results.
     * @return {void}
     */
    setFeatureSample(sample) {
        if (!this.featuresEnabled || !this.position || sample.sourceId || sample.method !== "click" ||
            sample.position?.lng !== this.position.lng || sample.position?.lat !== this.position.lat) return;
        const layers = new Map();
        for (const observation of sample.observations) {
            const group = layers.get(observation.sourceId) ?? [];
            group.push(observation);
            layers.set(observation.sourceId, group);
        }
        const messages = [];
        if (sample.state === "loading") messages.push("Looking for features…");
        else if (sample.state === "interrupted" || sample.state === "invalidated") messages.push(sample.message);
        else if (!layers.size && !sample.failedLayers) messages.push("No features found at this point.");
        if (sample.failedLayers) messages.push(sample.failedLayers + (sample.failedLayers === 1 ? " layer could" : " layers could") + " not be inspected.");
        this.emptyVectorResult = sample.state === "empty" && !layers.size && !sample.failedLayers;
        this.featureStatus.hidden = this.emptyVectorResult && !this.drawings.hidden;
        this.featureStatus.textContent = messages.join(" ");
        const position = this.position;
        this.features.replaceChildren(...Array.from(layers, ([sourceId, matches]) => {
            const {layerLabel: label, geometryKind} = matches[0];
            const count = matches.length;
            const row = this.document.createElement("li"), layer = this.document.createElement("span"), action = this.document.createElement("button");
            layer.textContent = label;
            action.type = "button";
            const choices = geometryKind === "line" && count > 1 ? this.#lineChoices(matches, position) : null;
            action.textContent = choices ? `View ${count} lines` : count + (count === 1 ? " feature" : " features");
            action.setAttribute("aria-label", (choices ? "" : "View ") + action.textContent + " from " + label);
            action.disabled = sample.state !== "ready";
            action.addEventListener("click", () => {
                if (!this.openFeatures(sourceId, position, Number(choices?.value ?? 0))) {
                    this.featureStatus.textContent = "Click this point again to open its features.";
                }
            });
            row.append(layer, action);
            if (choices) {
                choices.disabled = action.disabled;
                row.className = "point-line-matches";
                const control = this.document.createElement("label");
                control.append("Highlight line", choices);
                row.append(control);
            }
            return row;
        }));
    }

    /**
     * List lines in map-distance order, keeping unnamed and same-name branches distinct.
     * @param {import("./vector/inspection-observation.js").VectorInspectionObservation[]} matches Lines in one layer.
     * @param {{lng:number,lat:number}} position Click that supplied these alternatives.
     * @return {HTMLSelectElement} Line preview control for this layer.
     */
    #lineChoices(matches, position) {
        const choices = this.document.createElement("select");
        const {sourceId, layerLabel} = matches[0];
        choices.setAttribute("aria-label", "Highlight line in " + layerLabel);
        matches.forEach(({properties}, index) => {
            const option = this.document.createElement("option");
            option.value = String(index);
            const label = index === 0 ? "Closest" : "Line " + (index + 1);
            const name = properties.name ?? properties.NAME;
            option.textContent = typeof name === "string" && name.trim() ? label + " · " + name : label;
            choices.append(option);
        });
        choices.addEventListener("change", () => {
            if (this.position === position && !this.previewLine(sourceId, position, Number(choices.value))) {
                this.featureStatus.textContent = "Click this point again to see nearby lines.";
            }
        });
        return choices;
    }
}

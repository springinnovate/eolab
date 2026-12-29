/** Present the recorded inputs of a run or saved raster independently of the current map. */
import {getCatalogItemKey} from "./catalog-item-identity.js";

/**
 * Look up each recorded source without substituting a map layer or a similarly named dataset.
 * @param {string[][]} [datasets=[]] Distinct collection and item ID pairs in their original order.
 * @param {(source:{collectionId:string,itemId:string},signal?:AbortSignal)=>Promise<Object>} getItem Exact Catalog lookup.
 * @param {AbortSignal} [signal] Stop looking up sources when details close.
 * @return {Promise<Map<string,Object>>} Identity to Catalog Item, or just its identity if unavailable.
 */
export async function loadSourceDatasets(datasets = [], getItem, signal) {
    return new Map(await Promise.all(datasets.map(async ([collectionId, itemId]) => {
        const identity = {collection: collectionId, id: itemId};
        let item;
        try {
            item = await getItem({collectionId, itemId}, signal);
        } catch {
            // A missing source must not hide the other datasets or the saved settings.
        }
        return [getCatalogItemKey(identity), item ?? identity];
    })));
}

/** Explain a Catalog viewing restriction before offering to add the dataset.
 * @param {Object} item Current Catalog Item with this browser's license decision.
 * @return {string} Guidance for a denied view, otherwise an empty string.
 */
export function datasetViewRestriction(item) {
    const access = item.properties?.["eolab:license-access"];
    if (!access || access.allowed?.view) return "";
    return access.view === "key_required" ? "This layer needs an access key. Open Catalog to enter it."
        : "This dataset is unavailable for viewing. Check its details in Catalog.";
}

/**
 * @typedef {Object} SourceDatasetActions
 * @property {(item:Object)=>string|null} action Current add, adding, reveal or on-map state.
 * @property {(item:Object)=>Promise<void>} add Add without removing a concurrent addition.
 * @property {(item:Object)=>void} reveal Locate the retained view without changing visibility.
 * @property {(item:Object,button:HTMLButtonElement)=>void} open Inspect the exact Item and retain the return control.
 * @property {()=>boolean} available Whether this map offers Catalog actions.
 * @property {(item:Object)=>{filename:string,context:string|null,fullTitle:string}} describe Catalog display labels.
 */

/** Show one row per original dataset. Refresh the buttons in place to preserve keyboard focus.
 * @param {Document} doc Owning document.
 * @param {Map<string,Object>} datasets Catalog Items or their saved identities.
 * @param {SourceDatasetActions} actions Browser-provided Catalog commands.
 * @param {Map<string,string[]>} [roles] Submitted roles grouped by Catalog identity.
 * @return {{element:HTMLElement,refresh:()=>void}} Source list and map membership refresh.
 */
export function createSourceDatasets(doc, datasets, actions, roles) {
    const element = doc.createElement("div");
    const heading = doc.createElement("h4");
    heading.textContent = "Source datasets";
    element.append(heading);
    if (!datasets.size) {
        const empty = doc.createElement("p");
        empty.textContent = "No Catalog datasets were used.";
        element.append(empty);
    }
    const refreshers = [];
    const rows = Array.from(datasets.values(), item => {
        const label = item.properties ? actions.describe(item) : {filename: item.id, fullTitle: item.id};
        return {item, ...label};
    });
    for (const {item, filename, context, fullTitle} of rows) {
        const row = doc.createElement("div");
        row.className = "provenance-source";
        const duplicate = rows.some(other => other.item !== item && other.filename === filename);
        const detail = !item.properties ? item.collection : duplicate ? item.collection + " / " + item.id : context;
        const uses = roles?.get(getCatalogItemKey(item));
        const subject = uses?.length ? uses.join(", ") + " · " + filename : filename;
        const name = [subject, detail].filter(Boolean).join(" · ");
        const title = doc.createElement("button");
        title.type = "button";
        title.className = "provenance-title";
        title.textContent = subject;
        title.title = fullTitle;
        if (detail) {
            const caption = doc.createElement("small");
            caption.textContent = detail;
            title.append(caption);
        }
        title.addEventListener("click", () => actions.open(item, title));
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "provenance-map";
        const message = doc.createElement("p");
        message.setAttribute("role", "alert");
        row.append(title, button, message);
        element.append(row);
        if (!item.properties) {
            title.disabled = true;
            button.hidden = true;
            message.textContent = "Dataset unavailable in Catalog.";
            continue;
        }
        /** Render the current map action without guessing visibility from a layer name. @return {void} */
        function refresh() {
            title.disabled = !actions.available();
            const action = actions.action(item);
            const restriction = action === "add" ? datasetViewRestriction(item) : "";
            button.hidden = !action || Boolean(restriction);
            if (button.hidden) {
                message.textContent = restriction;
                return;
            }
            const retained = action === "reveal" || action === "on-map";
            if (retained) message.textContent = "";
            button.dataset.action = action;
            button.textContent = retained ? "On map" : action === "adding" ? "Adding…" : "Add to map";
            button.setAttribute("aria-label", action === "reveal" ? "On map — show " + name + " in Map layers"
                : button.textContent + " — " + name);
            button.setAttribute("aria-busy", String(action === "adding"));
            button.setAttribute("aria-disabled", String(action === "adding" || action === "on-map"));
        }
        button.addEventListener("click", async () => {
            const action = actions.action(item);
            if (action === "reveal") actions.reveal(item);
            if (action !== "add") return;
            message.textContent = "";
            try {
                await actions.add(item);
            } catch (error) {
                message.textContent = error.message;
            }
        });
        refreshers.push(refresh);
        refresh();
    }
    return {element, refresh: () => refreshers.forEach(refresh => refresh())};
}

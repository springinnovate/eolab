/** Browse the current Catalog matches for a completed AskEO answer. */

/** @typedef {{query?:string|string[],kind?:string,bounds?:string|null,group_by?:string|null,semantic?:boolean}} CatalogSearch Repeatable filters without page tokens or permission decisions. */
/** @typedef {{kind:"dataset",collection:string,id:string,title:string,dataset_kind:string|null,scope:string|null,geographic_extent?:string,groups:string[],observation_dates?:{datetime?:string,start_datetime?:string,end_datetime?:string},related?:boolean}} CatalogMatch A public result with reviewed scope or an optional extent from its bounds. Related suggestions are separate from exact matches. */

const kinds = {raster:"raster",vector:"vector",temporal:"time series",nonspatial:"nonspatial"};
const extents = {world:"world bounds",other:"smaller bounds",unknown:"unknown bounds"};
const groupNames = {
    risk:"risk", category:"category", kind:"data type", bounds:"bounding box", family:"product family",
    scope:"geographic coverage", contribution:"contribution", measurement:"measurement", scenario:"scenario",
};

/** Describe the actual search, independent of any summary or examples in the answer.
 * @param {CatalogSearch} search Filters applied by the server.
 * @returns {string} Visible disclosure label.
 */
function searchLabel(search) {
    const terms = Array.isArray(search.query) ? search.query.join(" or ") : search.query;
    const parts = [terms, kinds[search.kind], extents[search.bounds],
        search.group_by && "by " + groupNames[search.group_by], search.semantic && "with related suggestions"];
    return ["View matching datasets", ...parts.filter(Boolean)].join(" · ");
}

/** Append a page of controls at a time and move focus to the first newly revealed control.
 * @template T
 * @param {HTMLElement} host Group or dataset list.
 * @param {T[]} entries All entries in display order.
 * @param {string} noun Plural name for additional entries.
 * @param {(entry:T)=>HTMLElement} render Build one row and its actions.
 * @param {()=>void} resize Preserve the reading position after another page appears.
 * @returns {void}
 */
function appendPages(host, entries, noun, render, resize) {
    let offset = 0;
    /** Append up to 25 entries and offer the next page when more remain.
     * @returns {HTMLElement} First row in this nonempty page.
     */
    function appendPage() {
        const rows = entries.slice(offset, offset + 25).map(render);
        host.append(...rows);
        offset += rows.length;
        if (offset < entries.length) {
            const more = host.ownerDocument.createElement("button");
            more.type = "button";
            more.className = "ask-results-more";
            more.textContent = "Show more " + noun + " (" + offset + " of " + entries.length + " shown)";
            more.addEventListener("click", () => {
                more.remove();
                const first = appendPage();
                (first.querySelector("summary") ?? first.querySelector("button")).focus();
                resize();
            });
            host.append(more);
        }
        return rows[0];
    }
    if (entries.length) appendPage();
}

/** Show exact matches and related suggestions, keeping bounds separate from reviewed coverage.
 * @param {HTMLElement} host Open results for this search.
 * @param {CatalogSearch} search Original filters and optional grouping.
 * @param {CatalogMatch[]} matches Completed current search, in server order.
 * @param {(match:CatalogMatch,label:string)=>HTMLElement} dataset Build existing Catalog and map actions.
 * @param {()=>void} resize Preserve the reader's position when a group changes size.
 * @returns {void}
 */
function showMatches(host, search, matches, dataset, resize) {
    const doc = host.ownerDocument;
    const exact = matches.filter(match => !match.related);
    const related = matches.filter(match => match.related);
    const unknown = exact.filter(match => !match.scope && !match.geographic_extent);
    const titleCounts = new Map();
    const dateCounts = new Map();
    const dateLabels = new Map();
    for (const match of matches) {
        const {title, observation_dates:dates} = match;
        titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
        if (!dates) continue;
        const times = dates.start_datetime ? [dates.start_datetime, dates.end_datetime] : [dates.datetime];
        const date = times.filter(Boolean).map(time => time.replace("T", " ").replace(/Z$/, " UTC")).join(" to ");
        const label = title + " (" + date + ")";
        dateLabels.set(match, label);
        dateCounts.set(label, (dateCounts.get(label) ?? 0) + 1);
    }
    /** Render a dataset only when its group is opened.
     * @param {CatalogMatch} match Fresh, public Catalog record.
     * @returns {HTMLElement} Row with a distinct label for duplicate names.
     */
    function row(match) {
        if (titleCounts.get(match.title) === 1) return dataset(match, match.title);
        const dated = dateLabels.get(match);
        if (dated && dateCounts.get(dated) === 1) return dataset(match, dated);
        const type = kinds[match.dataset_kind] ?? match.collection;
        return dataset(match, (dated ?? match.title) + " (" + type + " · " + match.id + ")");
    }

    /** Create a collapsed group with its exact size.
     * @param {string} name Public group label.
     * @param {CatalogMatch[]} items Distinct datasets in this group.
     * @returns {HTMLDetailsElement} Group with controls created on first opening.
     */
    function group(name, items) {
        const details = doc.createElement("details");
        const summary = doc.createElement("summary");
        summary.textContent = name + " (" + items.length + ")";
        details.append(summary);
        details.addEventListener("toggle", () => {
            if (details.open && details.children.length === 1) appendPages(details, items, "datasets", row, resize);
            resize();
        });
        return details;
    }

    const count = doc.createElement("p");
    count.setAttribute("role", "status");
    count.textContent = exact.length === 0 ? "No exact matches in the current Catalog."
        : exact.length + (exact.length === 1 ? " match" : " matches") + " in the current Catalog.";
    host.replaceChildren(count);
    if (search.group_by && exact.length) {
        const groups = new Map();
        const missing = [];
        for (const match of exact) {
            if (!match.groups.length) missing.push(match);
            for (const label of match.groups) {
                if (!groups.has(label)) groups.set(label, []);
                groups.get(label).push(match);
            }
        }
        if (exact.some(match => match.groups.length > 1)) count.textContent += " Some datasets appear in several groups.";
        const sorted = [...groups].sort(([a, first], [b, second]) => second.length - first.length || a.localeCompare(b));
        const list = doc.createElement("div");
        host.append(list);
        appendPages(list, sorted, "groups", ([label, items]) => {
            const name = search.group_by === "bounds" ? extents[label] : search.group_by === "kind" ? kinds[label] : label;
            return group(search.group_by === "measurement" ? name : name[0].toUpperCase() + name.slice(1), items);
        }, resize);
        if (search.group_by === "scope") {
            const bounded = missing.filter(match => match.geographic_extent);
            if (bounded.length) host.append(group("Geographic extent only", bounded));
        } else if (missing.length) {
            host.append(group("No " + groupNames[search.group_by] + " label", missing));
        }
    }
    if (unknown.length) {
        if (search.group_by && search.group_by !== "scope") {
            const coverage = doc.createElement("p");
            coverage.textContent = "Geographic coverage of these matches";
            host.append(coverage);
        }
        host.append(group("Unknown coverage", unknown));
    }
    if (related.length) host.append(group("Related suggestions", related));
    if (!search.group_by && exact.length) {
        const list = doc.createElement("div");
        host.append(list);
        appendPages(list, exact, "datasets", row, resize);
    }
}

/** Load a fresh search on each expansion. Never present a partial stream as a complete list.
 * @param {HTMLElement} answer Completed answer containing the disclosure.
 * @param {CatalogSearch} search Repeatable filters from this answer.
 * @param {Object} options Panel-owned actions and conversation lifetime.
 * @param {()=>string} options.unavailable Explain blocked searches, or return an empty string to proceed.
 * @param {(signal:AbortSignal)=>Promise<CatalogMatch[]>} options.read Read the entire current search.
 * @param {(match:CatalogMatch,label:string,signal:AbortSignal)=>HTMLElement} options.dataset Build one actionable result.
 * @param {()=>void} options.resize Refresh navigation after changing answer height.
 * @param {AbortSignal} options.context Ends on map replacement, key removal or disposal.
 * @returns {()=>void} Refresh this search if it is open when panel access changes.
 */
export function appendCatalogResults(answer, search, {unavailable, read, dataset, resize, context}) {
    const doc = answer.ownerDocument;
    const details = doc.createElement("details");
    details.className = "ask-results";
    const summary = doc.createElement("summary");
    summary.textContent = searchLabel(search);
    const host = doc.createElement("div");
    details.append(summary, host);
    answer.append(details);
    /** @type {AbortController|null} */
    let current = null;

    /** Cancel pending reads and stop updating actions for rows no longer on screen.
     * @returns {void}
     */
    function clear() {
        current?.abort();
        current = null;
        host.replaceChildren();
    }

    /** Keep incomplete reads out of the list and allow retrying in place.
     * @returns {Promise<void>}
     */
    async function load() {
        clear();
        const controller = new AbortController();
        current = controller;
        const status = doc.createElement("p");
        status.setAttribute("role", "status");
        const reason = unavailable();
        status.textContent = reason || "Checking the current Catalog…";
        host.append(status);
        resize();
        if (reason) return;
        try {
            const matches = await read(controller.signal);
            if (controller.signal.aborted) return;
            showMatches(host, search, matches, (match, label) => dataset(match, label, controller.signal), resize);
        } catch (error) {
            if (controller.signal.aborted) return;
            status.textContent = "Couldn’t load all matching datasets.";
            const retry = doc.createElement("button");
            retry.type = "button";
            retry.className = "ask-results-more";
            retry.textContent = "Try again";
            retry.addEventListener("click", () => { summary.focus(); void load(); });
            host.replaceChildren(status, retry);
        }
        resize();
    }

    details.addEventListener("toggle", () => {
        if (details.open) void load();
        else { clear(); resize(); }
    }, {signal:context});
    context.addEventListener("abort", () => { clear(); details.remove(); }, {once:true});
    return () => { if (details.open) void load(); };
}

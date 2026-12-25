/** Browse the current Catalog matches for a completed AskEO answer. */
import {getCatalogItemKey} from "./catalog-item-identity.js";

/** @typedef {{kind:"dataset",id:string,title:string,collection:string,geographic_extent?:string}|{kind:"model"|"browser",id:string,title:string,version?:string}} AskReference Verified dataset or tool in citation order. Dataset bounds appear only when reviewed coverage is missing. */
/** @typedef {{query?:string|string[],kind?:string,bounds?:string|null,group_by?:string|null,semantic?:boolean}} CatalogSearch Repeatable filters without page tokens or permission decisions. */
/** @typedef {{kind:"dataset",collection:string,id:string,title:string,dataset_kind:string|null,scope:string|null,geographic_extent?:string,groups:string[],observation_dates?:{datetime?:string,start_datetime?:string,end_datetime?:string},related?:boolean}} CatalogMatch A public result with reviewed scope or an optional extent from its bounds. Related suggestions are separate from exact matches. */

const kinds = {raster:"raster",vector:"vector",temporal:"time series",nonspatial:"nonspatial"};
const extents = {world:"world bounds",other:"smaller bounds",unknown:"unknown bounds"};
const pageSize = 25;
const relatedPreviewSize = 5;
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

/** @typedef {Object} DatasetList One group or search with its own paging position.
 * @property {CatalogMatch[]} items All members in server order.
 * @property {string} searchName Heading for the search containing this list.
 * @property {string} [groupName] Heading within the search, if grouped.
 * @property {"group"|"matches"|"related"} kind How the list was opened.
 * @property {AbortSignal} signal Lifetime shared by all lists in this search.
 * @property {HTMLElement} sources Links to members cited in the answer.
 * @property {HTMLElement} note Counts for members shown in other lists.
 * @property {(available:CatalogMatch[])=>CatalogMatch[]} show Display and return the visible page of remaining members.
 */

/** Keep one visible row per Catalog item across the open lists in one answer.
 * Numbered sources stay in place. Prefer the group the reader just opened,
 * then ordinary exact matches, then related suggestions.
 * @param {AskReference[]} references All numbered sources, including those beyond the follow-up history limit.
 * @param {(container:HTMLElement,numbers:string[])=>void} linkSources Show jumps to the numbered sources in this list.
 * @returns {{citedTitles:Set<string>,open:(list:DatasetList)=>void,close:(list:DatasetList)=>void,refresh:()=>void}} Cited names and controls for sharing rows as the reader browses lists.
 */
export function createAnswerDatasetLists(references, linkSources) {
    const citations = new Map();
    const citedTitles = new Set();
    references.forEach((ref, index) => {
        if (ref.kind !== "dataset") return;
        citations.set(getCatalogItemKey(ref), "[" + (index + 1) + "]");
        citedTitles.add(ref.title);
    });
    /** @type {Set<DatasetList>} */
    const openLists = new Set();

    /** Reserve only rows on an open page, so later pages cannot hide a visible result.
     * @returns {void}
     */
    function refresh() {
        const groups = [], matches = [], suggestions = [];
        for (const list of openLists) {
            if (list.signal.aborted) openLists.delete(list);
            else if (list.kind === "group") groups.push(list);
            else if (list.kind === "matches") matches.push(list);
            else suggestions.push(list);
        }
        /** @type {Map<string,DatasetList>} */
        const shown = new Map();
        for (const list of [...groups.reverse(), ...matches, ...suggestions]) {
            const cited = [];
            const available = [];
            const elsewhere = new Map();
            for (const item of list.items) {
                const key = getCatalogItemKey(item);
                const owner = shown.get(key);
                if (citations.has(key)) cited.push(citations.get(key));
                else if (!owner) available.push(item);
                else {
                    const sameSearch = list.signal === owner.signal;
                    // Unknown coverage is already part of this search's exact matches.
                    if (sameSearch && list.kind === "matches") continue;
                    const heading = sameSearch ? owner.groupName : owner.searchName;
                    elsewhere.set(heading, (elsewhere.get(heading) ?? 0) + 1);
                }
            }
            if (cited.length && !list.sources.children.length) linkSources(list.sources, cited);
            const notes = [];
            for (const [name, count] of elsewhere) {
                notes.push(count + (count === 1 ? " dataset is" : " datasets are") + " listed under “" + name + "”.");
            }
            list.note.textContent = notes.join(" ");
            for (const item of list.show(available)) shown.set(getCatalogItemKey(item), list);
        }
    }
    return {
        citedTitles,
        open: list => { openLists.add(list); refresh(); },
        close: list => { openLists.delete(list); refresh(); },
        refresh,
    };
}

/** Page through groups or datasets, retaining controls when another list changes.
 * @template T
 * @param {HTMLElement} host Container for these rows and the next page button.
 * @param {string} noun Plural name for additional entries.
 * @param {(entry:T)=>HTMLElement} render Build one row and its actions.
 * @param {()=>void} resize Preserve the reading position after another page appears.
 * @param {()=>void} [refresh] Redistribute shared datasets when another page opens.
 * @param {Map<T,HTMLElement>} [rows] Reuse a dataset's buttons when it moves between groups in this search.
 * @param {number} [initialLimit] Rows to show before the first request for another full page.
 * @returns {(entries:T[])=>T[]} Show the available entries up to the current page and return those shown.
 */
function createPagedList(host, noun, render, resize, refresh, rows = new Map(), initialLimit = pageSize) {
    let limit = initialLimit;
    const more = host.ownerDocument.createElement("button");
    more.type = "button";
    more.className = "ask-results-more";
    /** @type {T[]} */
    let available = [];
    more.addEventListener("click", () => {
        const start = limit;
        limit += pageSize;
        if (refresh) refresh();
        else show(available);
        const first = host.children[start];
        (first.querySelector("summary") ?? first.querySelector("button")).focus();
        resize();
    });

    /** Keep the original order and avoid rebuilding controls that still appear.
     * @param {T[]} entries Current entries after accounting for other lists.
     * @returns {T[]} Entries visible through the current page.
     */
    function show(entries) {
        available = entries;
        const visible = entries.slice(0, limit);
        const controls = visible.map(entry => {
            if (!rows.has(entry)) rows.set(entry, render(entry));
            return rows.get(entry);
        });
        if (visible.length < entries.length) {
            more.textContent = "Show more " + noun + " (" + visible.length + " of " + entries.length + " shown)";
            controls.push(more);
        }
        const retained = new Set(controls);
        for (const child of [...host.children]) if (!retained.has(child)) child.remove();
        controls.forEach((control, index) => {
            if (host.children[index] !== control) host.insertBefore(control, host.children[index] ?? null);
        });
        return visible;
    }
    return show;
}

/** List exact matches before related suggestions and share rows across open groups and searches.
 * Keep extents from dataset bounds separate from reviewed coverage.
 * @param {HTMLElement} host Open results for this search.
 * @param {CatalogSearch} search Original filters and optional grouping.
 * @param {CatalogMatch[]} matches Completed current search, in server order.
 * @param {ReturnType<typeof createAnswerDatasetLists>} lists Open lists for this answer.
 * @param {AbortSignal} signal Ends when this search closes or reloads.
 * @param {(match:CatalogMatch,label:string)=>HTMLElement} dataset Build existing Catalog and map actions.
 * @param {()=>void} resize Preserve the reader's position when a group changes size.
 * @returns {void}
 */
function showMatches(host, search, matches, lists, signal, dataset, resize) {
    const doc = host.ownerDocument;
    const exact = matches.filter(match => !match.related);
    const related = matches.filter(match => match.related);
    const unknown = exact.filter(match => !match.scope && !match.geographic_extent);
    const searchName = searchLabel(search);
    /** @type {Map<CatalogMatch,HTMLElement>} */
    const controls = new Map();
    signal.addEventListener("abort", lists.refresh, {once:true});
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
    /** Distinguish a dataset from other matches and numbered sources with the same title.
     * @param {CatalogMatch} match Fresh, public Catalog record.
     * @returns {HTMLElement} Row with a distinct label for duplicate names.
     */
    function row(match) {
        if (titleCounts.get(match.title) === 1 && !lists.citedTitles.has(match.title)) return dataset(match, match.title);
        const dated = dateLabels.get(match);
        if (dated && dateCounts.get(dated) === 1) return dataset(match, dated);
        const type = kinds[match.dataset_kind] ?? match.collection;
        return dataset(match, (dated ?? match.title) + " (" + type + " · " + match.id + ")");
    }

    /** Build a full page of matches or a short preview of related suggestions, retaining the total count.
     * @param {CatalogMatch[]} items Distinct results in server order.
     * @param {string} [name] Group name, omitted for the ordinary list of exact matches.
     * @returns {HTMLElement} Group or list with its own position and shared dataset actions.
     */
    function buildResultList(items, name) {
        const sources = doc.createElement("div");
        const note = doc.createElement("p");
        const rows = doc.createElement("div");
        const isRelated = items[0].related;
        /** @type {DatasetList} */
        const list = {
            items, sources, note, signal, searchName, groupName:name,
            kind:isRelated ? "related" : name ? "group" : "matches",
            show:createPagedList(rows, "datasets", row, resize, lists.refresh, controls,
                isRelated ? relatedPreviewSize : pageSize),
        };
        if (!name) {
            host.append(sources, note);
            lists.open(list);
            return rows;
        }
        const details = doc.createElement("details");
        const summary = doc.createElement("summary");
        summary.textContent = name + " (" + items.length + ")";
        details.append(summary, sources, note, rows);
        details.addEventListener("toggle", () => {
            if (details.open) lists.open(list);
            else {
                rows.replaceChildren();
                lists.close(list);
            }
            resize();
        }, {signal});
        return details;
    }

    const count = doc.createElement("p");
    count.setAttribute("role", "status");
    count.textContent = exact.length === 0 ? "No exact matches in the current Catalog."
        : exact.length + (exact.length === 1 ? " match" : " matches") + " in the current Catalog.";
    host.replaceChildren(count);
    const ungrouped = !search.group_by && exact.length ? buildResultList(exact) : null;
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
        if (exact.some(match => match.groups.length > 1)) count.textContent += " Some datasets count toward several groups.";
        const sorted = [...groups].sort(([a, first], [b, second]) => second.length - first.length || a.localeCompare(b));
        const list = doc.createElement("div");
        host.append(list);
        const showGroups = createPagedList(list, "groups", ([label, items]) => {
            const name = search.group_by === "bounds" ? extents[label] : search.group_by === "kind" ? kinds[label] : label;
            return buildResultList(items, search.group_by === "measurement" ? name : name[0].toUpperCase() + name.slice(1));
        }, resize);
        showGroups(sorted);
        if (search.group_by === "scope") {
            const bounded = missing.filter(match => match.geographic_extent);
            if (bounded.length) host.append(buildResultList(bounded, "Geographic extent only"));
        } else if (missing.length) {
            host.append(buildResultList(missing, "No " + groupNames[search.group_by] + " label"));
        }
    }
    if (unknown.length) {
        if (search.group_by && search.group_by !== "scope") {
            const coverage = doc.createElement("p");
            coverage.textContent = "Geographic coverage of these matches";
            host.append(coverage);
        }
        host.append(buildResultList(unknown, "Unknown coverage"));
    }
    if (ungrouped) host.append(ungrouped);
    if (related.length) host.append(buildResultList(related, "Related suggestions"));
}

/** Load a fresh search on each expansion. Never present a partial stream as a complete list.
 * @param {HTMLElement} answer Completed answer containing the disclosure.
 * @param {CatalogSearch} search Repeatable filters from this answer.
 * @param {Object} options Panel-owned actions and conversation lifetime.
 * @param {ReturnType<typeof createAnswerDatasetLists>} options.lists Shared dataset rows for this answer.
 * @param {()=>string} options.unavailable Explain blocked searches, or return an empty string to proceed.
 * @param {(signal:AbortSignal)=>Promise<CatalogMatch[]>} options.read Read the entire current search.
 * @param {(match:CatalogMatch,label:string,signal:AbortSignal)=>HTMLElement} options.dataset Build one actionable result.
 * @param {()=>void} options.resize Refresh navigation after changing answer height.
 * @param {AbortSignal} options.context Ends on map replacement, key removal or disposal.
 * @returns {()=>void} Refresh this search if it is open when panel access changes.
 */
export function appendCatalogResults(answer, search, {lists, unavailable, read, dataset, resize, context}) {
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
            showMatches(host, search, matches, lists, controller.signal,
                (match, label) => dataset(match, label, controller.signal), resize);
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

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FakeRasterControlElement } from "../test-support/raster/fake-controls-document.js";

import {
  buildCatalogItemDetails,
  buildCatalogSearch,
  buildCatalogSearchRequest,
  buildSubstringFilter,
  CatalogFootprintController,
  CatalogResultStream,
  CatalogSearchClient,
  CatalogSearchSyntaxError,
  CatalogSurpriseClient,
  MOUNTED_GEOTIFF_COLLECTION_ID,
  MOUNTED_VECTOR_COLLECTION_ID,
  TEMPORAL_COLLECTION_ID,
  createDebouncedAction,
  findPaginationLink,
  formatCatalogItemCount,
  formatCatalogVisualizationReason,
  formatScanReconciliation,
  formatScanProgressCounts,
  formatScanTiming,
  formatScanStatusSummary,
  getRasterVisualization,
} from "../src/catalog.js";

const emptyItemCollection = {
  type: "FeatureCollection",
  features: [],
  links: [],
  numberMatched: 0,
};
const expectedSubstringProperties = [
  "title",
  "description",
  "eolab_datetime_text",
  "eolab_end_datetime_text",
  "eolab_metadata_text",
];
const observationTimeFilter = {
  op: "or",
  args: [
    { op: "isnull", args: [{ property: "eolab_time_basis" }] },
    { op: "<>", args: [{ property: "eolab_time_basis" }, "source-modified"] },
  ],
};
const rasterTypeFilter = {
  op: "=",
  args: [
    { property: "collection" },
    MOUNTED_GEOTIFF_COLLECTION_ID,
  ],
};
const vectorTypeFilter = {
  op: "=",
  args: [
    { property: "collection" },
    MOUNTED_VECTOR_COLLECTION_ID,
  ],
};

function expectedSubstringFilter(searchText) {
  return {
    op: "or",
    args: expectedSubstringProperties.map((propertyName) => ({
      op: "like",
      args: [
        { op: "casei", args: [{ property: propertyName }] },
        { op: "casei", args: [`%${searchText}%`] },
      ],
    })),
  };
}

function catalogFilter(searchText) {
  return buildCatalogSearch(searchText).filter;
}

function itemCollectionResponse(
  itemCollection = emptyItemCollection,
  numberMatchedEstimated = false,
) {
  return new Response(JSON.stringify(itemCollection), {
    status: 200,
    headers: {
      "X-EOLab-Number-Matched-Estimated": String(numberMatchedEstimated),
    },
  });
}

test("buildSubstringFilter preserves literal filename and date text", () => {
  assert.deepEqual(buildSubstringFilter(" Grassland_2004%\\ABC "), {
    op: "or",
    args: expectedSubstringProperties.map((propertyName) => ({
      op: "like",
      args: [
        { op: "casei", args: [{ property: propertyName }] },
        { op: "casei", args: ["%Grassland\\_2004\\%\\\\ABC%"] },
      ],
    })),
  });
  assert.equal(buildSubstringFilter("   "), null);
});

test("buildSubstringFilter treats partial and invalid dates as literal text", () => {
  const partialDateFilter = buildSubstringFilter(" 2025-01 ");
  const invalidDateFilter = buildSubstringFilter("2025-13");

  assert.deepEqual(
    partialDateFilter.args.map((comparison) => comparison.args[1]),
    Array(expectedSubstringProperties.length).fill({
      op: "casei",
      args: ["%2025-01%"],
    }),
  );
  assert.deepEqual(
    invalidDateFilter.args.map((comparison) => comparison.args[1]),
    Array(expectedSubstringProperties.length).fill({
      op: "casei",
      args: ["%2025-13%"],
    }),
  );
});

test("buildCatalogSearch preserves literal filenames and dates", () => {
  assert.deepEqual(
    catalogFilter("my_cog_filename.tif"),
    expectedSubstringFilter("my\\_cog\\_filename.tif"),
  );
  assert.deepEqual(
    catalogFilter("2025-01-01T12:30"),
    expectedSubstringFilter("2025-01-01T12:30"),
  );
  assert.deepEqual(
    catalogFilter("Z:\\bigbucket\\barley.tif"),
    expectedSubstringFilter("Z:\\\\bigbucket\\\\barley.tif"),
  );
  assert.equal(catalogFilter("  "), null);
});

test("buildCatalogSearch combines each literal search term with AND", () => {
  assert.deepEqual(catalogFilter("ESA 2020"), {
    op: "and",
    args: [
      expectedSubstringFilter("ESA"),
      expectedSubstringFilter("2020"),
    ],
  });
});

test("buildCatalogSearch filters mounted raster, vector and temporal Items", () => {
  assert.deepEqual(catalogFilter(" TYPE:RASTER "), rasterTypeFilter);
  assert.deepEqual(catalogFilter("type:vector"), vectorTypeFilter);
  assert.deepEqual(catalogFilter("type:temporal"), {
    op: "=", args: [{ property: "collection" }, TEMPORAL_COLLECTION_ID],
  });
  assert.deepEqual(
    buildCatalogSearch(
      "barley type:raster date:2020-01-01..2020-03-31",
    ),
    {
      filter: {
        op: "and",
        args: [
          expectedSubstringFilter("barley"),
          rasterTypeFilter,
          observationTimeFilter,
        ],
      },
      datetime: "2020-01-01T00:00:00Z/2020-03-31T23:59:59.999999Z",
    },
  );
});

test("buildCatalogSearch builds inclusive UTC day and date-range searches", () => {
  assert.deepEqual(buildCatalogSearch("date:2025-01-15"), {
    filter: observationTimeFilter,
    datetime: "2025-01-15T00:00:00Z/2025-01-15T23:59:59.999999Z",
  });
  assert.deepEqual(
    buildCatalogSearch("ESA date:2024-02-29..2025-01-15"),
    {
      filter: { op: "and", args: [expectedSubstringFilter("ESA"), observationTimeFilter] },
      datetime: "2024-02-29T00:00:00Z/2025-01-15T23:59:59.999999Z",
    },
  );
});

test("buildCatalogSearch expands shortened calendar date periods", () => {
  assert.deepEqual(buildCatalogSearch("date:2020"), {
    filter: observationTimeFilter,
    datetime: "2020-01-01T00:00:00Z/2020-12-31T23:59:59.999999Z",
  });
  assert.deepEqual(buildCatalogSearch("date:2020-01"), {
    filter: observationTimeFilter,
    datetime: "2020-01-01T00:00:00Z/2020-01-31T23:59:59.999999Z",
  });
  assert.deepEqual(buildCatalogSearch("date:2024-02"), {
    filter: observationTimeFilter,
    datetime: "2024-02-01T00:00:00Z/2024-02-29T23:59:59.999999Z",
  });
  assert.deepEqual(buildCatalogSearch("date:2020-01..2020-03"), {
    filter: observationTimeFilter,
    datetime: "2020-01-01T00:00:00Z/2020-03-31T23:59:59.999999Z",
  });
  assert.deepEqual(buildCatalogSearch("date:2020..2020-03-15"), {
    filter: observationTimeFilter,
    datetime: "2020-01-01T00:00:00Z/2020-03-15T23:59:59.999999Z",
  });
});

test("buildCatalogSearch rejects ambiguous or invalid date filters", () => {
  const invalidSearches = [
    "date:",
    "date:20",
    "date:2025-1",
    "date:2025-01-1",
    "date:2025-00",
    "date:2025-13",
    "date:2025-02-29",
    "date:0000-01-01",
    "date:2025-01-01..",
    "date:..2025-01-01",
    "date:2025-01-01...2025-02-01",
    "date:2025-02-01..2025-01-01",
    "date:2025-01-01 date:2025-02-01",
  ];
  for (const invalidSearch of invalidSearches) {
    assert.throws(
      () => buildCatalogSearch(invalidSearch),
      CatalogSearchSyntaxError,
    );
  }
  assert.throws(
    () => buildCatalogSearch("date:2025-02-01..2025-01-01"),
    {
      name: "CatalogSearchSyntaxError",
      message: "The date range start must not be after its end.",
    },
  );
  assert.throws(
    () => buildCatalogSearch("date:2025-02-29"),
    {
      name: "CatalogSearchSyntaxError",
      message: "2025-02-29 is not a valid UTC calendar date.",
    },
  );
});

test("Catalog search help presents shortened date periods", () => {
  const catalogMarkup = readFileSync(
    new URL("../index.html", import.meta.url),
    "utf8",
  );

  assert.match(catalogMarkup, /date:2020-01/);
  assert.match(catalogMarkup, /date:2020-01\.\.2020-03/);
});

test("buildCatalogSearch rejects syntax outside the field contract", () => {
  const invalidSearches = [
    "format:",
    "format:geotiff",
    "type:",
    "type:points",
    "type:raster type:raster",
    "type:raster type:vector",
    "viewable:",
    "viewable:false",
    "viewable:true",
    "datatype:cog",
    "collection:rasters",
    "barley & type:raster",
  ];
  for (const invalidSearch of invalidSearches) {
    assert.throws(
      () => buildCatalogSearch(invalidSearch),
      CatalogSearchSyntaxError,
    );
  }
});

test("Catalog search help presents raster, vector and temporal type filters", () => {
  const catalogMarkup = readFileSync(
    new URL("../index.html", import.meta.url),
    "utf8",
  );

  assert.match(
    catalogMarkup,
    /type:raster,\s+type:vector, type:temporal, type:nonspatial/,
  );
  assert.match(
    catalogMarkup,
    /ESA type:raster date:2020-01-01\.\.2020-12-31/,
  );
});

/**
 * Verify the surprise action remains between Catalog search and its results.
 *
 * @returns {void}
 */
function testSurpriseActionOrder() {
  const catalogMarkup = readFileSync(
    new URL("../index.html", import.meta.url),
    "utf8",
  );
  const searchEnd = catalogMarkup.indexOf(
    "</label>",
    catalogMarkup.indexOf('id="catalog-search"'),
  );
  const surpriseButton = catalogMarkup.indexOf('id="surprise-catalog"');
  const catalogResults = catalogMarkup.indexOf('id="catalog-results-scroll"');

  assert.ok(searchEnd < surpriseButton);
  assert.ok(surpriseButton < catalogResults);
  assert.match(
    catalogMarkup,
    /<button[\s\S]*id="surprise-catalog"[\s\S]*type="button"/,
  );
  assert.match(catalogMarkup, /id="catalog-surprise-status" role="status"/);
}

test("Surprise me appears immediately after Catalog search", testSurpriseActionOrder);

test("CatalogSurpriseClient sends active filters and prior Item identity", async () => {
  let capturedRequest;
  const selectedItem = {
    type: "Feature",
    id: "item-random",
    collection: "collection-a",
    properties: { title: "Random Item" },
  };
  const client = new CatalogSurpriseClient(
    "/api/catalog/surprise",
    async (url, options) => {
      capturedRequest = { url, options };
      return new Response(JSON.stringify({ item: selectedItem }), {
        status: 200,
      });
    },
  );

  assert.deepEqual(
    await client.surprise(
      "barley type:raster date:2020-01..2020-03",
      { collection: "collection-a", id: "item-previous" },
    ),
    selectedItem,
  );

  assert.equal(capturedRequest.url, "/api/catalog/surprise");
  assert.equal(capturedRequest.options.method, "POST");
  assert.deepEqual(JSON.parse(capturedRequest.options.body), {
    search: buildCatalogSearchRequest(
      "barley type:raster date:2020-01..2020-03",
    ),
    exclude: { collection: "collection-a", id: "item-previous" },
  });
  assert.equal(
    "limit" in JSON.parse(capturedRequest.options.body).search,
    false,
  );
});

test("CatalogSurpriseClient reports no-match detail", async () => {
  const client = new CatalogSurpriseClient(
    "/api/catalog/surprise",
    async () => new Response(
      JSON.stringify({ detail: "No Catalog Items match the active filters" }),
      { status: 404 },
    ),
  );

  await assert.rejects(
    client.surprise("date:1900"),
    /No Catalog Items match the active filters/,
  );
});

test("Surprise selection preserves the result-loading path", () => {
  const mainSource = readFileSync(
    new URL("../src/main.js", import.meta.url),
    "utf8",
  );
  const handlerStart = mainSource.indexOf(
    'surpriseCatalogButton.addEventListener("click"',
  );
  const handlerEnd = mainSource.indexOf(
    "refreshCatalogButton.addEventListener",
    handlerStart,
  );
  const surpriseHandler = mainSource.slice(handlerStart, handlerEnd);

  assert.match(surpriseHandler, /selectCatalogItem\(item\)/);
  assert.match(surpriseHandler, /catalogState\.searchText/);
  assert.doesNotMatch(surpriseHandler, /catalogSearchInput\.value/);
  assert.doesNotMatch(surpriseHandler, /loadCatalog\(/);
  assert.doesNotMatch(surpriseHandler, /replaceChildren\(/);
});

for (const lateReply of ["success", "failure"]) {
  test(`editing Catalog search supersedes a late ${lateReply} before the next request`, async () => {
    const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const load = main.slice(main.indexOf("    function observeNextCatalogPage("), main.indexOf("    /** Append the provider's next page"));
    const events = main.slice(main.indexOf("    const scheduleCatalogSearch"), main.indexOf("    refreshCatalogButton.addEventListener"));
    const elements = Object.fromEntries(
      ["catalogSearchInput", "catalogSearchError", "retryPageButton", "catalogResultsElement", "catalogMessageElement",
       "catalogSummaryElement", "streamStatusElement", "refreshCatalogButton", "surpriseCatalogButton", "catalogSurpriseStatus"]
        .map(name => [name, new FakeRasterControlElement()]),
    );
    const oldSearch = Promise.withResolvers();
    const randomFilters = [], searches = [], displayed = [];
    let resumeTyping;
    const dependencies = {
      ...elements, createDebouncedAction, CATALOG_SEARCH_DEBOUNCE_MILLISECONDS: 300, CatalogSearchSyntaxError,
      window: {setTimeout: callback => { resumeTyping = callback; return 1; }, clearTimeout() {}},
      catalogState: {searchSequence: 0, surpriseRequestGeneration: 0, resultViews: new Map(), collectionsDocument: {}, selectedItem: null},
      catalogMapActions: {clearTransientState() {}}, pageObserver: {unobserve() {}, takeRecords() { return []; }},
      loadSentinelElement: {}, clearCatalogSelection() {}, catalogSystemStateElements: {}, applyCatalogSystemState() {},
      appendCatalogPage: page => displayed.push(page), selectCatalogItem() {},
      resultStream: {restart(query) { searches.push(query); return query === "pelican" ? oldSearch.promise : Promise.resolve(query); }},
      surpriseClient: new CatalogSurpriseClient("/surprise", (_url, request) => {
        randomFilters.push(JSON.parse(request.body).search);
        return Promise.resolve(Response.json({item: {id: "match", collection: "test", type: "Feature"}}));
      }),
    };
    const loadCatalog = new Function(...Object.keys(dependencies), load + events + "\nreturn loadCatalog;")(...Object.values(dependencies));
    elements.catalogSearchInput.value = "pelican";
    const pending = loadCatalog();
    elements.catalogSearchInput.value = "mangrove";
    elements.catalogSearchInput.dispatchEvent(new Event("input"));
    if (lateReply === "success") oldSearch.resolve("pelican");
    else oldSearch.reject(new Error("Previous search unavailable"));
    await pending;
    assert.deepEqual(searches, ["pelican"], "typing still debounces the server request");
    assert.equal(elements.surpriseCatalogButton.disabled, true);
    assert.deepEqual(displayed, []);
    assert.equal(elements.catalogSummaryElement.textContent, "Updating results…");
    assert.equal(elements.catalogResultsElement.getAttribute("aria-busy"), "true");
    if (lateReply === "failure") await loadCatalog(); // A scan can refresh Catalog while typing.
    resumeTyping();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(searches, ["pelican", "mangrove"]);
    assert.deepEqual(displayed, ["mangrove"]);
    assert.equal(elements.surpriseCatalogButton.disabled, false);
    elements.surpriseCatalogButton.dispatchEvent(new Event("click"));
    assert.deepEqual(randomFilters, [buildCatalogSearchRequest("mangrove")]);
  });
}

test("CatalogSearchClient sends a standard STAC CQL2 substring search", async () => {
  let capturedRequest;
  const client = new CatalogSearchClient(
    "/stac",
    async (url, options) => {
      capturedRequest = { url, options };
      return itemCollectionResponse();
    },
  );

  await client.search("2004");

  assert.equal(capturedRequest.url, "/stac/search");
  assert.equal(capturedRequest.options.method, "POST");
  assert.deepEqual(JSON.parse(capturedRequest.options.body), {
    limit: 20,
    "filter-lang": "cql2-json",
    filter: {
      op: "or",
      args: expectedSubstringProperties.map((propertyName) => ({
        op: "like",
        args: [
          { op: "casei", args: [{ property: propertyName }] },
          { op: "casei", args: ["%2004%"] },
        ],
      })),
    },
  });
});

test("CatalogSearchClient limits results to the selected dataset type", async () => {
  let capturedRequest;
  const client = new CatalogSearchClient("/stac", async (url, options) => {
    capturedRequest = { url, options };
    return itemCollectionResponse();
  });

  await client.search("type:vector");

  assert.equal(capturedRequest.url, "/stac/search");
  assert.deepEqual(
    JSON.parse(capturedRequest.options.body).filter,
    vectorTypeFilter,
  );
});

test("CatalogSearchClient combines STAC datetime with text", async () => {
  let capturedRequest;
  const client = new CatalogSearchClient("/stac", async (url, options) => {
    capturedRequest = { url, options };
    return itemCollectionResponse();
  });

  await client.search("barley date:2020-01..2020-03");

  assert.deepEqual(JSON.parse(capturedRequest.options.body), {
    limit: 20,
    "filter-lang": "cql2-json",
    filter: { op: "and", args: [expectedSubstringFilter("barley"), observationTimeFilter] },
    datetime: "2020-01-01T00:00:00Z/2020-03-31T23:59:59.999999Z",
  });
});

test("CatalogSearchClient rejects invalid syntax without a request", () => {
  let requestCount = 0;
  const client = new CatalogSearchClient("/stac", async () => {
    requestCount += 1;
    return itemCollectionResponse();
  });

  assert.throws(
    () => client.search("format:geotiff"),
    CatalogSearchSyntaxError,
  );
  assert.throws(
    () => client.search("date:2025-02-29"),
    CatalogSearchSyntaxError,
  );
  assert.equal(requestCount, 0);
});

test("CatalogSearchClient invokes fetch with the global receiver", async () => {
  let invocationReceiver;
  async function receiverSensitiveFetch() {
    invocationReceiver = this;
    if (this !== globalThis) {
      throw new TypeError("Illegal invocation");
    }
    return itemCollectionResponse();
  }
  const client = new CatalogSearchClient("/stac", receiverSensitiveFetch);

  await client.search("");

  assert.equal(invocationReceiver, globalThis);
});

test("Catalog raster title lookup uses exact titles and includes later matches", async () => {
  const requests = [];
  const client = new CatalogSearchClient("/stac", async (url, options) => {
    requests.push({url, options});
    return itemCollectionResponse({...emptyItemCollection, numberMatched: 2,
      features: [{id: requests.length}],
      links: requests.length === 1 ? [{rel: "next", href: "/stac/search?token=next"}] : [],
    });
  });
  const titles = ["NDVI median (assessment year 2018)", "Rainfall variability (assessment year 2018)"];
  const items = await client.findRasterTitles(titles, new AbortController().signal);
  assert.deepEqual(items, [{id: 1}, {id: 2}]);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    collections: ["eolab-mounted-geotiffs"], limit: 2, "filter-lang": "cql2-json",
    filter: {op: "or", args: titles.map(title => ({op: "=", args: [{property: "title"}, title]}))},
  });
  assert.equal(requests[1].url, "/stac/search?token=next");
});

test("CatalogSearchClient follows the provider pagination contract", async () => {
  let capturedRequest;
  const client = new CatalogSearchClient(
    "/stac",
    async (url, options) => {
      capturedRequest = { url, options };
      return itemCollectionResponse();
    },
  );

  await client.follow({
    rel: "next",
    href: "/stac/search",
    method: "POST",
    headers: { "Search-Context": "catalog" },
    body: {
      limit: 20,
      filter: { op: "like", args: [{ property: "title" }, "%2004%"] },
      token: "next:item-20",
    },
  });

  assert.equal(capturedRequest.url, "/stac/search");
  assert.equal(capturedRequest.options.headers.get("Search-Context"), "catalog");
  assert.deepEqual(JSON.parse(capturedRequest.options.body), {
    limit: 20,
    filter: { op: "like", args: [{ property: "title" }, "%2004%"] },
    token: "next:item-20",
  });
});

test("CatalogSearchClient ignores a superseded response", async () => {
  const pendingResponses = [];
  const client = new CatalogSearchClient("/stac", (url, options) => {
    return new Promise((resolve) => {
      pendingResponses.push({ url, options, resolve });
    });
  });

  const firstRequest = client.search("first");
  const secondRequest = client.search("second");
  pendingResponses[1].resolve(
    itemCollectionResponse(
      {
        type: "FeatureCollection",
        features: [{ id: "second" }],
        links: [],
        numberMatched: 1,
      },
    ),
  );
  pendingResponses[0].resolve(
    itemCollectionResponse(
      {
        type: "FeatureCollection",
        features: [{ id: "first" }],
        links: [],
        numberMatched: 1,
      },
    ),
  );

  assert.equal(await firstRequest, null);
  assert.equal((await secondRequest).features[0].id, "second");
  assert.equal(pendingResponses[0].options.signal.aborted, true);
});

test("formatCatalogItemCount displays exact and estimated totals", () => {
  const itemCollection = {
    features: Array.from({ length: 20 }),
    numberMatched: 106967,
  };

  assert.equal(
    formatCatalogItemCount(itemCollection, false),
    "106,967 Items",
  );
  itemCollection.numberMatchedEstimated = true;
  assert.equal(
    formatCatalogItemCount(itemCollection, false),
    "106,967 (est.) Items",
  );
});

test("formatCatalogItemCount handles empty, singular, and filtered results", () => {
  assert.equal(formatCatalogItemCount(emptyItemCollection, false), "0 Items");
  assert.equal(
    formatCatalogItemCount({ features: [{}], numberMatched: 1 }, false),
    "1 Item",
  );
  assert.equal(
    formatCatalogItemCount({ features: [{}], numberMatched: 1 }, true),
    "1 matching Item",
  );
  assert.equal(
    formatCatalogItemCount({ features: [], numberMatched: 534 }, true),
    "534 matching Items",
  );
});

test("formatScanStatusSummary shows recency, live progress, and failures", () => {
  assert.equal(
    formatScanStatusSummary({
      state: "not_started",
      failed: 0,
      finishedAt: null,
    }),
    "No scan has run since startup",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "discovering",
      failed: 0,
      finishedAt: null,
    }),
    "Scanning now · Discovering datasets",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "scanning",
      sourceDatasetsDiscovered: 2487,
      sourceDatasetsProcessed: 1200,
      failed: 12,
      finishedAt: null,
    }),
    "Scanning now · 1,200 of 2,487 datasets processed",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "completed",
      failed: 0,
      finishedAt: "2026-08-22T21:05:34.123456Z",
    }),
    "Last scanned at 2026-08-22 21:05:34 UTC",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "completed",
      failed: 1,
      finishedAt: "2026-08-22T21:05:34Z",
    }),
    "Last scanned at 2026-08-22 21:05:34 UTC · 1 dataset error",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "completed",
      failed: 2487,
      finishedAt: "2026-08-22T21:05:34Z",
    }),
    "Last scanned at 2026-08-22 21:05:34 UTC · 2,487 dataset errors",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "failed",
      failed: 0,
      finishedAt: "2026-08-22T21:06:03Z",
    }),
    "Last scan failed at 2026-08-22 21:06:03 UTC",
  );
  assert.equal(
    formatScanStatusSummary({
      state: "failed",
      failed: 0,
      finishedAt: null,
    }),
    "Last scan failed at time unavailable",
  );
  assert.throws(
    () => formatScanStatusSummary({ state: "complete", failed: 0 }),
    /Unknown scan state: complete/,
  );
});

test("formatScanProgressCounts separates source datasets from catalog Items", () => {
  assert.equal(
    formatScanProgressCounts({
      sourceDatasetsDiscovered: 4,
      sourceDatasetsProcessed: 3,
      catalogItemsProduced: 5,
      catalogItemsWritten: 2,
      catalogItemsAlreadyPresent: 1,
      failed: 1,
    }),
    "4 source datasets discovered · 3 source datasets processed · " +
      "5 catalog Items produced · 2 catalog Items written (1 new, " +
      "1 existing) · 1 failed",
  );
});

test("formatScanReconciliation reports cleanup progress and failures", () => {
  assert.equal(
    formatScanReconciliation({
      state: "checking",
      checked: 1234,
      missing: 12,
      removed: 0,
      error: null,
    }),
    "Catalog cleanup: Checking · 1,234 checked · 12 missing · 0 removed",
  );
  assert.equal(
    formatScanReconciliation({
      state: "completed",
      checked: 1234,
      missing: 12,
      removed: 12,
      error: null,
    }),
    "Catalog cleanup: Complete · 1,234 checked · 12 missing · 12 removed",
  );
  assert.equal(
    formatScanReconciliation({
      state: "failed",
      checked: 800,
      missing: 2,
      removed: 0,
      error: "NFS unavailable",
    }),
    "Catalog cleanup: Failed · 800 checked · 2 missing · 0 removed · NFS unavailable",
  );
});

test("formatScanTiming distinguishes wall and cumulative worker clocks", () => {
  assert.deepEqual(
    formatScanTiming(
      {
        elapsedSeconds: 3723.4,
        catalogInventorySeconds: 0.023,
        discoverySeconds: 62,
        metadataResultWaitSeconds: 59.6,
        metadataWorkerSeconds: 10800,
        metadataIoWaitSeconds: 9000,
        metadataProcessingSeconds: 1800,
        catalogWriteSeconds: 4.25,
        reconciliationSeconds: 65,
        cacheInvalidationSeconds: 0,
      },
      32,
      2,
      100,
    ),
    [
      { label: "Elapsed wall time", value: "1h 2m 3s" },
      { label: "Catalog inventory", value: "23 ms" },
      { label: "Dataset discovery", value: "1m 2s" },
      { label: "Waiting for metadata results", value: "59.6 s" },
      { label: "Metadata reads (32 shared workers, cumulative)", value: "3h 0m 0s" },
      {
        label: "Metadata I/O wait (estimated, cumulative)",
        value: "2h 30m 0s",
      },
      {
        label: "Metadata processing CPU (cumulative)",
        value: "30m 0s",
      },
      {
        label: "Catalog writes (2 writers, 100 Items/batch, cumulative)",
        value: "4.3 s",
      },
      { label: "Catalog cleanup", value: "1m 5s" },
      { label: "Search-count refresh", value: "0 ms" },
    ],
  );
});

test("CatalogSearchClient requires a valid numberMatched", async () => {
  const client = new CatalogSearchClient("/stac", async () => {
    return itemCollectionResponse(
      { type: "FeatureCollection", features: [], links: [] },
    );
  });

  await assert.rejects(
    client.search(""),
    /STAC Item Search response has no valid numberMatched/,
  );
});

test("CatalogSearchClient requires count estimate provenance", async () => {
  const client = new CatalogSearchClient("/stac", async () => {
    return new Response(JSON.stringify(emptyItemCollection), { status: 200 });
  });

  await assert.rejects(
    client.search(""),
    /Catalog response has no count estimate header/,
  );
});

test("findPaginationLink returns standard STAC pagination relations", () => {
  const nextLink = { rel: "next", href: "/next" };
  const previousLink = { rel: "prev", href: "/previous" };
  const document = { links: [nextLink, previousLink] };

  assert.equal(findPaginationLink(document, ["next"]), nextLink);
  assert.equal(findPaginationLink(document, ["prev"]), previousLink);
});

test("CatalogResultStream keeps one provider page ready", async () => {
  let resolvePrefetch;
  const followedLinks = [];
  const secondPageLink = { rel: "next", href: "/second-page" };
  const thirdPageLink = { rel: "next", href: "/third-page" };
  const secondPage = {
    ...emptyItemCollection,
    links: [thirdPageLink],
    numberMatched: 60,
  };
  const searchClient = {
    async search() {
      return {
        ...emptyItemCollection,
        links: [secondPageLink],
        numberMatched: 60,
      };
    },
    follow(link) {
      followedLinks.push(link);
      return new Promise((resolve) => {
        resolvePrefetch = resolve;
      });
    },
  };
  const resultStream = new CatalogResultStream(searchClient);
  await resultStream.restart("");

  const firstPrefetch = resultStream.prefetchNextPage();
  const sharedPrefetch = resultStream.prefetchNextPage();
  resolvePrefetch(secondPage);

  assert.equal(await firstPrefetch, secondPage);
  assert.equal(await sharedPrefetch, secondPage);
  assert.equal(await resultStream.loadNextPage(), secondPage);
  assert.deepEqual(followedLinks, [secondPageLink]);
  assert.equal(resultStream.hasNextPage, true);
});

test("CatalogResultStream prevents duplicate next-page requests", async () => {
  let resolveNextPage;
  const followedLinks = [];
  const nextLink = { rel: "next", href: "/next-page" };
  const searchClient = {
    async search() {
      return { ...emptyItemCollection, links: [nextLink], numberMatched: 2 };
    },
    follow(link) {
      followedLinks.push(link);
      return new Promise((resolve) => {
        resolveNextPage = resolve;
      });
    },
  };
  const resultStream = new CatalogResultStream(searchClient);
  await resultStream.restart("");

  const pendingPage = resultStream.loadNextPage();
  assert.equal(await resultStream.loadNextPage(), null);
  assert.deepEqual(followedLinks, [nextLink]);

  resolveNextPage({ ...emptyItemCollection, numberMatched: 2 });
  assert.notEqual(await pendingPage, null);
  assert.equal(resultStream.hasNextPage, false);
  assert.equal(await resultStream.loadNextPage(), null);
  assert.equal(followedLinks.length, 1);
});

test("CatalogResultStream retains a failed page for retry", async () => {
  const followedLinks = [];
  const nextLink = { rel: "next", href: "/retry-page" };
  const searchClient = {
    async search() {
      return { ...emptyItemCollection, links: [nextLink], numberMatched: 1 };
    },
    async follow(link) {
      followedLinks.push(link);
      if (followedLinks.length === 1) {
        throw new Error("temporary failure");
      }
      return { ...emptyItemCollection, numberMatched: 1 };
    },
  };
  const resultStream = new CatalogResultStream(searchClient);
  await resultStream.restart("");

  await assert.rejects(resultStream.loadNextPage(), /temporary failure/);
  assert.equal(resultStream.hasNextPage, true);
  assert.notEqual(await resultStream.loadNextPage(), null);
  assert.deepEqual(followedLinks, [nextLink, nextLink]);
});

test("CatalogResultStream ignores a page from a superseded search", async () => {
  let resolveOldPage;
  const searchClient = {
    async search(searchText) {
      return {
        ...emptyItemCollection,
        links: searchText === "old"
          ? [{ rel: "next", href: "/old-page" }]
          : [],
        numberMatched: searchText === "old" ? 2 : 0,
      };
    },
    follow() {
      return new Promise((resolve) => {
        resolveOldPage = resolve;
      });
    },
  };
  const resultStream = new CatalogResultStream(searchClient);
  await resultStream.restart("old");
  const oldPageRequest = resultStream.loadNextPage();

  await resultStream.restart("new");
  resolveOldPage({ ...emptyItemCollection, numberMatched: 2 });

  assert.equal(await oldPageRequest, null);
  assert.equal(resultStream.hasNextPage, false);
});

test("buildCatalogItemDetails presents scanned GeoTIFF metadata", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "stable-item-id",
      collection: "eolab-mounted-geotiffs",
      bbox: [-123, 48.8, -122.7, 49],
      geometry: { type: "Polygon", coordinates: [] },
      properties: {
        datetime: "2025-02-11T17:31:52Z",
        title: "Model Outputs/grassland_2002.tif",
        description: "Item datetime uses the filesystem modification time.",
        "proj:epsg": 4326,
        "proj:shape": [2, 3],
      },
      assets: {
        data: {
          href: "file:///data/Model Outputs/grassland_2002.tif",
          type: "image/tiff; application=geotiff; profile=cloud-optimized",
          title: "Model Outputs/grassland_2002.tif",
          roles: ["data"],
          updated: "2025-02-11T17:31:52Z",
          "file:size": 2048,
          "raster:bands": [{ data_type: "uint8", nodata: 0 }],
        },
      },
    },
    [{ id: "eolab-mounted-geotiffs", title: "Mounted GeoTIFFs" }],
    "bigboi -- Z:\\bigbucket",
  );

  assert.equal(inspector.title, "Model Outputs/grassland_2002.tif");
  assert.equal(
    inspector.description,
    "Item datetime uses the filesystem modification time.",
  );
  assert.deepEqual(inspector.metadata, [
    { label: "Item ID", value: "stable-item-id" },
    {
      label: "Collection",
      value: "Mounted GeoTIFFs (eolab-mounted-geotiffs)",
    },
    { label: "Dataset type", value: "Raster" },
    { label: "Item datetime", value: "2025-02-11T17:31:52Z" },
    { label: "Footprint geometry", value: "Polygon" },
    { label: "Bounding box", value: "-123, 48.8, -122.7, 49" },
    { label: "Coordinate reference system", value: "EPSG:4326" },
    { label: "Raster dimensions", value: "3 × 2 pixels" },
  ]);
  assert.deepEqual(inspector.assets, [
    {
      key: "data",
      title: "Model Outputs/grassland_2002.tif",
      metadata: [
        {
          label: "Original location",
          value: "bigboi -- Z:\\bigbucket\\Model Outputs\\grassland_2002.tif",
        },
        {
          label: "Media type",
          value: "image/tiff; application=geotiff; profile=cloud-optimized",
        },
        { label: "Roles", value: "data" },
        { label: "File modified", value: "2025-02-11T17:31:52Z" },
        { label: "File size", value: "2 KiB" },
        { label: "Storage profile", value: "Cloud Optimized GeoTIFF" },
      ],
      bands: [
        {
          title: "Band 1",
          metadata: [
            { label: "Data type", value: "uint8" },
            { label: "Nodata", value: "0" },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(inspector.fields, []);
});

test("getRasterVisualization classifies every mounted GeoTIFF as prepared", () => {
  assert.deepEqual(
    getRasterVisualization({
      collection: "eolab-mounted-geotiffs",
      assets: { data: {} },
    }),
    {},
  );
  assert.equal(
    getRasterVisualization({
      collection: "eolab-mounted-vectors",
      assets: {},
    }),
    null,
  );
});

test("Catalog visualization reasons name the selected dataset", () => {
  const item = {
    id: "vector-stable-id",
    properties: { title: "Vectors/habitat.gpkg" },
    assets: {
      data: {
        title: "Vectors/habitat.gpkg",
      },
    },
  };

  assert.equal(
    formatCatalogVisualizationReason(
      item,
      "Visualization unavailable: the deployed reader rejected this layer.",
    ),
    "Visualization for habitat.gpkg unavailable: the deployed reader " +
      "rejected this layer.",
  );
});

test("Catalog visualization reasons use safe fallbacks without invented detail", () => {
  assert.equal(
    formatCatalogVisualizationReason(
      {
        id: "safe-item-id",
        properties: { title: "nested\\roads.geojson" },
        assets: { data: {} },
      },
      "Visualization unavailable: this vector format is not supported.",
    ),
    "Visualization for roads.geojson unavailable: this vector format is " +
      "not supported.",
  );
  assert.equal(formatCatalogVisualizationReason(null, undefined), "");
  assert.equal(
    formatCatalogVisualizationReason(
      { properties: { title: "ignored.gpkg" } },
      "Rendering request failed (404)",
    ),
    "Rendering request failed (404)",
  );
  const contextualReason =
    "Visualization for roads.geojson unavailable: reader failed.";
  assert.equal(
    formatCatalogVisualizationReason(
      { properties: { title: "roads.geojson" } },
      contextualReason,
    ),
    contextualReason,
  );
});

test("buildCatalogItemDetails presents mounted Shapefile metadata", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "shapefile-stable-id",
      collection: "eolab-mounted-vectors",
      bbox: [-123, 48, -122, 49],
      geometry: { type: "Polygon", coordinates: [] },
      properties: {
        datetime: "2025-04-03T12:30:00Z",
        title: "Vectors/habitat.shp",
        description: "Item datetime uses the latest component modification time.",
        "proj:epsg": 3857,
        "table:row_count": 12345,
        "table:columns": [
          { name: "geometry", type: "Polygon" },
          { name: "habitat", type: "str:80" },
          { name: "rank", type: "int:18" },
        ],
        "table:primary_geometry": "geometry",
      },
      assets: {
        shp: {
          href: "file:///scan-source/Vectors/habitat.shp",
          type: "application/vnd.shp",
          title: "Vectors/habitat.shp",
          roles: ["data"],
          updated: "2025-04-03T12:30:00Z",
        },
        dbf: {
          href: "file:///scan-source/Vectors/habitat.dbf",
          type: "application/vnd.dbf",
          title: "Vectors/habitat.dbf",
          roles: ["data"],
        },
      },
    },
    [{ id: "eolab-mounted-vectors", title: "Mounted vector datasets" }],
    "bigboi -- Z:\\bigbucket",
  );

  assert.deepEqual(inspector.metadata, [
    { label: "Item ID", value: "shapefile-stable-id" },
    {
      label: "Collection",
      value: "Mounted vector datasets (eolab-mounted-vectors)",
    },
    { label: "Dataset type", value: "Vector" },
    { label: "Item datetime", value: "2025-04-03T12:30:00Z" },
    { label: "Footprint geometry", value: "Polygon" },
    { label: "Bounding box", value: "-123, 48, -122, 49" },
    { label: "Coordinate reference system", value: "EPSG:3857" },
    { label: "Feature count", value: "12,345" },
    { label: "Declared feature geometry type", value: "Polygon" },
  ]);
  assert.deepEqual(inspector.fields, [
    { label: "habitat", value: "str:80" },
    { label: "rank", value: "int:18" },
  ]);
  assert.deepEqual(
    inspector.assets.map((asset) => ({
      key: asset.key,
      location: asset.metadata[0],
      bands: asset.bands,
    })),
    [
      {
        key: "shp",
        location: {
          label: "Original location",
          value: "bigboi -- Z:\\bigbucket\\Vectors\\habitat.shp",
        },
        bands: [],
      },
      {
        key: "dbf",
        location: {
          label: "Original location",
          value: "bigboi -- Z:\\bigbucket\\Vectors\\habitat.dbf",
        },
        bands: [],
      },
    ],
  );
});

test("buildCatalogItemDetails presents File Geodatabase layer metadata", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "file-geodatabase-stable-id",
      collection: "eolab-mounted-vectors",
      geometry: { type: "Polygon", coordinates: [] },
      properties: {
        datetime: "2025-05-06T07:08:09Z",
        title: "Data/Habitat.gdb/habitat",
        "eolab:layer_name": "habitat",
        "eolab:layer_alias": "Priority habitat",
        "table:row_count": 1,
        "table:columns": [{ name: "geometry", type: "Polygon" }],
        "table:primary_geometry": "geometry",
      },
      assets: {},
    },
    [],
    "/mounted",
  );

  assert.deepEqual(inspector.metadata.slice(-4), [
    { label: "Layer name", value: "habitat" },
    { label: "Layer alias", value: "Priority habitat" },
    { label: "Feature count", value: "1" },
    { label: "Declared feature geometry type", value: "Polygon" },
  ]);
});

test("buildCatalogItemDetails omits unavailable vector conventions", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "vector-without-table-metadata",
      collection: "eolab-mounted-vectors",
      geometry: { type: "Point", coordinates: [0, 0] },
      properties: {
        datetime: "2026-08-22T00:00:00Z",
        title: "Vectors/minimal.vector",
      },
      assets: {},
    },
    [],
    "/mounted",
  );

  assert.equal(
    inspector.metadata.some(({ label }) => label === "Feature count"),
    false,
  );
  assert.equal(
    inspector.metadata.some(
      ({ label }) => label === "Declared feature geometry type",
    ),
    false,
  );
  assert.deepEqual(inspector.fields, []);
});

test("buildCatalogItemDetails omits unavailable optional metadata", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "minimal-item",
      collection: "sample",
      geometry: null,
      properties: {
        datetime: null,
        start_datetime: "2024-06-15T00:00:00Z",
        end_datetime: "2024-06-16T00:00:00Z",
        title: "<img src=x onerror=alert(1)>",
      },
      assets: {},
    },
    [],
    "/shared/bigbucket",
  );

  assert.equal(inspector.title, "<img src=x onerror=alert(1)>");
  assert.equal(inspector.description, null);
  assert.deepEqual(inspector.metadata, [
    { label: "Item ID", value: "minimal-item" },
    { label: "Collection", value: "sample" },
    {
      label: "Item datetime range",
      value: "2024-06-15T00:00:00Z – 2024-06-16T00:00:00Z",
    },
  ]);
  assert.deepEqual(inspector.assets, []);
  assert.deepEqual(inspector.fields, []);
});

test("buildCatalogItemDetails preserves non-file Asset locations", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "remote-item",
      collection: "sample",
      geometry: null,
      properties: { datetime: "2025-01-01T00:00:00Z" },
      assets: {
        data: { href: "https://example.test/data.tif" },
      },
    },
    [],
    "bigboi -- Z:\\bigbucket",
  );

  assert.deepEqual(inspector.assets[0].metadata, [
    { label: "Location", value: "https://example.test/data.tif" },
  ]);
});

test("buildCatalogItemDetails classifies only known mounted Collections", () => {
  const inspector = buildCatalogItemDetails(
    {
      id: "external-item",
      collection: "constructor",
      geometry: null,
      properties: { datetime: "2025-01-01T00:00:00Z" },
      assets: { data: { href: "file:///external/data.tif" } },
    },
    [],
    "bigboi -- Z:\\bigbucket",
  );

  assert.equal(
    inspector.metadata.some(({ label }) => label === "Dataset type"),
    false,
  );
  assert.deepEqual(inspector.assets[0].metadata, [
    { label: "Location", value: "file:///external/data.tif" },
  ]);
});

test("createDebouncedAction runs only the latest scheduled action", () => {
  const scheduledActions = new Map();
  const clearedIdentifiers = [];
  let nextIdentifier = 1;
  const calls = [];
  const timer = {
    setTimeout(action) {
      const identifier = nextIdentifier++;
      scheduledActions.set(identifier, action);
      return identifier;
    },
    clearTimeout(identifier) {
      clearedIdentifiers.push(identifier);
      scheduledActions.delete(identifier);
    },
  };
  const debouncedAction = createDebouncedAction(
    (value) => calls.push(value),
    300,
    timer,
  );

  debouncedAction("first");
  debouncedAction("second");
  scheduledActions.get(2)();

  assert.deepEqual(clearedIdentifiers, [1]);
  assert.deepEqual(calls, ["second"]);
});

test("CatalogFootprintController distinguishes selection and preview", () => {
  const removedLayers = [];
  const fitBoundsCalls = [];
  const map = {
    removeLayer(layer) {
      removedLayers.push(layer);
    },
    fitBounds(bounds, options) {
      fitBoundsCalls.push({ bounds, options });
    },
  };
  const layers = [];
  const layerFactory = (item, state) => {
    const paddedBounds = { item: item.id, padded: true };
    const layer = {
      item,
      state,
      addTo(receivedMap) {
        assert.equal(receivedMap, map);
        return this;
      },
      getBounds() {
        return {
          isValid: () => true,
          pad: () => paddedBounds,
        };
      },
    };
    layers.push(layer);
    return layer;
  };
  const controller = new CatalogFootprintController(map, layerFactory);
  const selectedItem = { id: "selected", collection: "catalog" };
  const previewItem = { id: "preview", collection: "catalog" };

  controller.select(selectedItem);
  controller.preview(previewItem);
  controller.clearPreview();
  controller.preview(selectedItem);

  assert.deepEqual(
    layers.map((layer) => layer.state),
    ["selected", "preview"],
  );
  assert.deepEqual(removedLayers, [layers[1]]);
  assert.deepEqual(fitBoundsCalls, [
    {
      bounds: { item: "selected", padded: true },
      options: { maxZoom: 9 },
    },
  ]);

  controller.clear();
  assert.deepEqual(removedLayers, [layers[1], layers[0]]);
});


test("temporal Catalog details show observation labels and summarize monthly sources", () => {
  const item = {
    id: "era5", collection: TEMPORAL_COLLECTION_ID,
    geometry: { type: "Polygon", coordinates: [] }, bbox: [-180, -90, 180, 90],
    properties: {
      title: "ERA5 weather", datetime: null,
      start_datetime: "2023-12-31T23:00:00Z", end_datetime: "2024-01-02T00:00:00Z",
      "cube:dimensions": {
        time: { type: "temporal", extent: ["2024-01-01T00:00:00Z", "2024-01-02T00:00:00Z"] },
      },
      "cube:variables": {
        t2m: { description: "2 metre temperature", unit: "K" },
        tp: { description: "Total precipitation", unit: "m" },
      },
    },
    assets: {
      "eolab:temporal-source": { href: "file:///data/era5/dataset.yaml", roles: ["metadata"] },
      ...Object.fromEntries(Array.from({ length: 1200 }, (_, index) => [
        `${1900 + Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, "0")}`,
        { href: `urn:eolab:temporal:era5:${index}`, roles: ["data"] },
      ])),
    },
  };
  assert.deepEqual(getRasterVisualization(item), { temporal: true });
  const details = buildCatalogItemDetails(item, [], "/data");
  const metadata = Object.fromEntries(details.metadata.map(({ label, value }) => [label, value]));
  assert.equal(metadata["Dataset type"], "Raster time series");
  assert.equal(metadata["Observation times (UTC)"], "2024-01-01T00:00:00Z – 2024-01-02T00:00:00Z");
  assert.equal(metadata.Variables, "2 metre temperature (t2m; K); Total precipitation (tp; m)");
  assert.equal(metadata["Months with data"], "1200");
  assert.equal(details.assets, null);
});

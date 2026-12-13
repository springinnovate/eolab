import assert from "node:assert/strict";
import test from "node:test";
import {readSelectedFeatures} from "../../src/vector/lasso.js";

import {
    assessCatalogVector,
    classifyVectorNumbers,
    countVectorFilter,
    describeVectorArtifact,
    downloadVectorLayer,
    getVectorFieldValues,
    getVectorFilterExtent,
    getVectorLayerStatistics,
    publishVector,
    styleVector,
    summarizeVectorCategories,
    validateVectorFieldCalculation,
    VectorRenderingRequestError,
} from "../../src/vector/api.js";

const VECTOR_ITEM = Object.freeze({
    collection: "eolab-mounted-vectors",
    id: "geopackage-0123456789abcdef01234567",
});

test("vector downloads use the original layer and private credentials even in a filtered view", async () => {
    const mime = "application/geopackage+sqlite3";
    const signal = new AbortController().signal;
    for (const identity of [
        {collectionId: VECTOR_ITEM.collection, itemId: VECTOR_ITEM.id, assetKey: "data"},
        {uploadId: "a".repeat(32)},
        {kind: "runArtifact", jobId: "b".repeat(32), artifactId: "c".repeat(32)},
    ]) {
        const layer = {...identity, layerName: "sites"};
        const blob = await downloadVectorLayer({...layer, filter: {rules: [{field: "x"}]},
            calculatedFields: [{name: "twice", expression: "'x' * 2"}]}, signal, async (url, options) => {
            assert.equal(url, "/api/vector-sampling/download");
            assert.equal(options.method, "POST");
            assert.equal(options.signal, signal);
            assert.equal(options.credentials, "same-origin");
            assert.equal(options.cache, "no-store");
            assert.equal(options.headers.Accept, mime);
            assert.equal(options.headers["X-EOLab-Uploads"], identity.uploadId ? "1" : undefined);
            assert.equal(options.headers["X-EOLab-Processing"], identity.jobId ? "1" : undefined);
            assert.deepEqual(JSON.parse(options.body), {...layer, filter: {}});
            return new Response("geopackage", {headers: {"Content-Type": mime}});
        });
        assert.equal(await blob.text(), "geopackage");
        await assert.rejects(downloadVectorLayer(layer, signal, async () =>
            Response.json({detail: "The layer exceeds the 1 GB limit."}, {status: 413})), /1 GB/);
        await assert.rejects(downloadVectorLayer(layer, signal, async () => new Response("html")), /GeoPackage/);
    }
});

test("selected attributes preserve exact IDs, missing values and private ownership", async () => {
    const selection = {uploadId: "a".repeat(32), layerName: "sites", filter: {}};
    const featureIds = ["-7", "9007199254740993"];
    const features = [{id: featureIds[0], properties: {x: -3, y: null, name: "CO2", parcel: {integer:"-9007199254740993"}, code:"001"}},
        {id: featureIds[1], properties: {x: 1.25, y: 4, name: "Café"}}];
    const signal = new AbortController().signal;
    const polygon = {type: "Polygon", coordinates: [[[0, 0], [1, 0], [0, 1], [0, 0]]]};
    const membership = {matched: 2, featureIds, geometry: null};
    const selected = await readSelectedFeatures(selection, polygon, signal, async (url, options) => {
        assert.equal(url, "/api/vector-sampling/lasso");
        assert.deepEqual(JSON.parse(options.body), {selection, polygon});
        assert.equal(options.signal, signal);
        assert.equal(options.credentials, "same-origin");
        assert.equal(options.cache, "no-store");
        assert.equal(options.headers["X-EOLab-Uploads"], "1");
        assert.equal(options.headers["X-EOLab-Processing"], "1");
        return Response.json({...membership, features});
    });
    for (const status of [200, 422, 500]) {
        await assert.rejects(readSelectedFeatures(selection, null, signal,
            async () => Response.json({}, {status})), /matching features/);
    }
    assert.deepEqual(selected.selection, {...selection, filter: {lasso: polygon}});
    assert.deepEqual(selected.features, [{...features[0], properties:{...features[0].properties, parcel:-9007199254740993n}}, features[1]]);
    for (const invalid of [[], features.slice(1), [...features].reverse(),
        [features[0], {...features[1], id: Number(featureIds[1])}],
        [features[0], {...features[1], properties: {x: []}}],
        [features[0], {...features[1], properties: {x: {integer:"001"}}}],
        [features[0], {...features[1], properties: {x: {integer:"5", extra:true}}}]]) {
        await assert.rejects(readSelectedFeatures(selection, polygon, signal,
            async () => Response.json({...membership, features: invalid})), /incomplete or invalid/);
    }
    await assert.rejects(readSelectedFeatures(selection, polygon, signal,
        async () => Response.json({detail: "This result has expired."}, {status: 410})), /expired/);
});

test("layer benchmarks use the artifact owner and bound each request without truncating fields", async () => {
    const source = {kind: "runArtifact", jobId: "a".repeat(32), artifactId: "b".repeat(32), layerName: "areas"};
    const fields = Array.from({length: 33}, (_, index) => "Field " + index);
    const signal = new AbortController().signal;
    const batches = [];
    const statistics = await getVectorLayerStatistics(source, fields, signal, async (url, options) => {
        assert.equal(url, "/api/vector-sampling/layer-statistics");
        assert.equal(options.method, "POST");
        assert.equal(options.cache, "no-store");
        assert.equal(options.credentials, "same-origin");
        assert.equal(options.signal, signal);
        assert.equal(options.headers["X-EOLab-Processing"], "1");
        const body = JSON.parse(options.body);
        assert.deepEqual(body.source, {...source, filter: {}});
        batches.push(body.fields.length);
        return Response.json(body.fields.map(field => ({field, count: 0, mean: null, minimum: null, maximum: null})));
    });
    assert.deepEqual(batches, [32, 1]);
    assert.deepEqual(statistics.map(summary => summary.field), fields);
    await assert.rejects(getVectorLayerStatistics(source, ["Field 1"], signal, async () =>
        Response.json([{field: "Field 1", count: 1, mean: null, minimum: 0, maximum: 0}])), /invalid/);
});

test("formula validation sends original metadata and definitions without source access", async () => {
    const fields = [{name: "Population total", type: "integer64"}, {name: "Owner's score", type: "str"}];
    const calculatedFields = [{version: 1, name: "Scaled", expression: "'Population total' * 2", numericText: false}];
    const abort = new AbortController();
    await validateVectorFieldCalculation(fields, calculatedFields, abort.signal, async (url, options) => {
        assert.equal(url, "/api/vector-calculations/validate");
        assert.equal(options.method, "POST");
        assert.equal(options.credentials, "same-origin");
        assert.equal(options.cache, "no-store");
        assert.equal(options.signal, abort.signal);
        assert.deepEqual(JSON.parse(options.body), {
            fields: {"Population total": "integer64", "Owner's score": "str"}, calculatedFields,
        });
        return new Response(null, {status: 204});
    });
});

test("formula validation exposes syntax and name errors while preserving cancellation", async () => {
    for (const detail of ["Finish the expression with a number.", [{msg: "Choose another output field name."}]]) {
        await assert.rejects(validateVectorFieldCalculation([], [], undefined, async () =>
            Response.json({detail}, {status: 422})), typeof detail === "string" ? /Finish the expression/ : /output field name/);
    }
    await assert.rejects(validateVectorFieldCalculation([], [], undefined, async () => {
        throw new TypeError("Failed to fetch");
    }), /Could not check the expression/);
    await assert.rejects(validateVectorFieldCalculation([], [], undefined, async () =>
        new Response("unexpected response")), /invalid expression check/);
    const cancelled = new DOMException("Aborted", "AbortError");
    await assert.rejects(validateVectorFieldCalculation([], [], undefined, async () => { throw cancelled; }),
        error => error === cancelled);
});

test("generated vectors use run-owned metadata, rendering, values and extent endpoints", async () => {
    const source = {kind: "runArtifact", jobId: "a".repeat(32), artifactId: "b".repeat(32)};
    const base = `/api/vector-rendering/artifacts/${source.jobId}/${source.artifactId}`;
    const metadata = {...source, layerName: "processed", geometryKind: "polygon", fields: {region_name: "str", score: "float"},
        featureCount: 2, bbox: [0, 0, 1, 1]};
    assert.deepEqual(await describeVectorArtifact(source, undefined, async (url, options) => {
        assert.equal(url, base); assert.equal(options.credentials, "same-origin"); assert.equal(options.cache, "no-store");
        return Response.json(metadata);
    }), metadata);
    await publishVector({...metadata, name: "Totals", path: "must-not-send"}, async (url, options) => {
        assert.equal(url, `${base}/layers`); assert.deepEqual(JSON.parse(options.body), {});
        assert.equal(options.headers["X-EOLab-Processing"], "1");
        return Response.json({layerName: "eolab:result", bbox: metadata.bbox, geometryKind: "polygon",
            styleName: "vector-polygon", style: {geometryKind: "polygon"}});
    });
    const query = {field: "state_name", search: "Ca", offset: 0};
    await getVectorFieldValues(source, query, undefined, async (url, options) => {
        assert.equal(new URL(url, "https://test").pathname, `${base}/field-values`);
        assert.equal(options.method, "GET"); assert.equal(options.body, undefined);
        return Response.json({field: query.field, values: ["California"], nextOffset: null, truncated: false});
    });
    await getVectorFilterExtent(source, {enabled: false, match: "all", rules: []}, undefined, async (url, options) => {
        assert.equal(url, `${base}/extent`); assert.deepEqual(Object.keys(JSON.parse(options.body)), ["filter"]);
        assert.equal(options.headers["X-EOLab-Processing"], "1");
        return Response.json({matched: 2, bbox: [0, 0, 1, 1]});
    });
    const selected = {enabled: true, match: "all", rules: [], featureIds: ["9007199254740993"]};
    let selectedRequest;
    await getVectorFilterExtent(metadata, selected, undefined, async (url, options) => {
        selectedRequest = {url, options};
        return Response.json({matched: 1, bbox: [2, 2, 2, 2]});
    });
    assert.equal(selectedRequest.url, "/api/vector-sampling/extent");
    assert.deepEqual(JSON.parse(selectedRequest.options.body), {...source, layerName: "processed", filter: selected});
    assert.equal(selectedRequest.options.headers["X-EOLab-Processing"], "1");
    await assert.rejects(describeVectorArtifact(source, undefined, async () => Response.json({...metadata, artifactId: "c".repeat(32)})), /invalid vector/);
    await assert.rejects(describeVectorArtifact(source, undefined, async () => Response.json({detail: "This result expired."}, {status: 404})), /expired/);
});

test("prepared field values send only Catalog identity and matching page, preserving exact strings", async () => {
    const source = { collectionId: "vectors", itemId: "countries", path: "must-not-send", filter: {} };
    const query = { field: "name", search: " ß ", offset: 50 };
    const controller = new AbortController();
    const page = { field: "name", values: ["", "  literal  ", "NULL", "é", "a\nb", "x".repeat(257)], nextOffset: 56, truncated: true };
    assert.deepEqual(await getVectorFieldValues(source, query, controller.signal, async (url, options) => {
        assert.equal(url, "/api/catalog/vector-field-values");
        assert.equal(options.method, "POST"); assert.equal(options.signal, controller.signal);
        assert.equal(options.cache, "no-store"); assert.equal(options.credentials, "same-origin");
        assert.deepEqual(JSON.parse(options.body), { collectionId: "vectors", itemId: "countries", ...query, limit: 50 });
        return Response.json(page);
    }), page);
});

test("prepared upload values use the browser cookie and encode exact search text", async () => {
    const source = { uploadId: "owned/id" }, query = { field: "Group & name", search: "a+b &é", offset: 0 };
    const page = { field: query.field, values: ["a+b &é"], nextOffset: null, truncated: false };
    assert.deepEqual(await getVectorFieldValues(source, query, undefined, async (url, options) => {
        const parsed = new URL(url, "https://eolab.test");
        assert.equal(parsed.pathname, "/api/vector-uploads/owned%2Fid/field-values");
        assert.deepEqual(Object.fromEntries(parsed.searchParams), { field: query.field, search: query.search, offset: "0", limit: "50" });
        assert.equal(options.method, "GET"); assert.equal(options.body, undefined);
        assert.equal(options.credentials, "same-origin"); assert.equal(options.cache, "no-store");
        return Response.json(page);
    }), page);
    await assert.rejects(getVectorFieldValues(source, query, undefined, async () => new Response("", { status: 404 })), /browser that uploaded/);
});

test("prepared value lookup rejects malformed pages and preserves unavailable, transport and abort failures", async () => {
    const source = { collectionId: "vectors", itemId: "countries" }, query = { field: "name", search: "", offset: 0 };
    const valid = { field: "name", values: ["exact"], nextOffset: null, truncated: false };
    for (const page of [null, {...valid, field: "other"}, {...valid, values: [null]}, {...valid, values: [1]},
        {...valid, values: Array(51).fill("a")}, {...valid, nextOffset: 0}, {...valid, nextOffset: 2},
        {...valid, values: [], nextOffset: 1}, {...valid, truncated: "false"}, {...valid, truncated: undefined},
        {field: "name", values: []}]) {
        await assert.rejects(getVectorFieldValues(source, query, undefined, async () => Response.json(page)), /invalid response/);
    }
    await assert.rejects(getVectorFieldValues(source, query, undefined, async () => new Response("not JSON")), /invalid response/);
    await assert.rejects(getVectorFieldValues(source, query, undefined, async () => Response.json({detail: "Choose a string field with prepared values."}, {status: 409})), /prepared values/);
    await assert.rejects(getVectorFieldValues(source, query, undefined, async () => { throw Error("offline"); }), /connection/);
    await assert.rejects(getVectorFieldValues(source, query, undefined, async () => { throw new DOMException("Cancelled", "AbortError"); }), {name: "AbortError"});
});

test("filter count distinguishes queue saturation and expiry from incomplete counts", async () => {
    const controller = new AbortController();
    for (const [status, category] of [[429, "filter_count_queue_full"], [503, "filter_count_queue_timeout"]]) {
        await assert.rejects(countVectorFilter(VECTOR_ITEM, {}, controller.signal, async (url, options) => {
            assert.equal(url, "/api/vector-rendering/filter-counts");
            assert.equal(options.signal, controller.signal);
            return new Response(JSON.stringify({ detail: { category, message: "Apply filter again to retry counting." } }), { status });
        }), error => error instanceof VectorRenderingRequestError && error.category === category);
    }
    const incomplete = { matched: null, total: null, complete: false };
    assert.deepEqual(await countVectorFilter(VECTOR_ITEM, {}, undefined, async () =>
        new Response(JSON.stringify(incomplete))), incomplete);
    await assert.rejects(countVectorFilter(VECTOR_ITEM, {}, controller.signal, async () => {
        throw new DOMException("Canceled", "AbortError");
    }), { name: "AbortError" });
});

test("vector assessment sends only the selected Catalog identity", async () => {
    const requests = [];
    const assessedItem = { ...VECTOR_ITEM, properties: {} };

    assert.deepEqual(await assessCatalogVector(
        VECTOR_ITEM,
        async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify(assessedItem), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        }
    ), assessedItem);
    assert.deepEqual(requests, [{
        url: "/api/vector-rendering/assessments",
        options: {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                collectionId: VECTOR_ITEM.collection,
                itemId: VECTOR_ITEM.id,
            }),
        },
    }]);
});

test("vector publication validates exact fixed-style WMS metadata", async () => {
    const publication = {
        layerName: `eolab:${VECTOR_ITEM.id}`,
        bbox: [-123, 48, -122, 49],
        geometryKind: "polygon",
        styleName: "vector-polygon",
        style: {
            geometryKind: "polygon",
            fillColor: "#a855f7",
            fillOpacity: 0.38,
            strokeColor: "#581c87",
            strokeOpacity: 1,
            strokeWidth: 2,
            pointSize: null,
            label: null,
        },
    };

    assert.deepEqual(await publishVector(
        VECTOR_ITEM,
        async () => new Response(JSON.stringify(publication), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        })
    ), publication);

    await assert.rejects(
        publishVector(
            VECTOR_ITEM,
            async () => new Response(JSON.stringify({
                ...publication,
                styleName: "dynamic-raster",
            }), { status: 200 })
        ),
        /invalid layer contract/
    );
});

test("vector styling sends complete symbol state and accepts an opaque approval", async () => {
    const requests = [];
    const style = {
        geometryKind: "line",
        fillColor: null,
        fillOpacity: null,
        strokeColor: "#f97316",
        strokeOpacity: 0.75,
        strokeWidth: 4,
        pointSize: null,
        label: {
            field: "name",
            fontFamily: "SansSerif",
            fontSize: 12,
            fontWeight: "bold",
            fontColor: "#112233",
            haloColor: "#ffffff",
            haloWidth: 1.5,
            placement: "follow-line",
            minimumZoom: 6,
        },
    };
    const result = {
        styleName: "opaque-style-approval",
        style,
    };

    assert.deepEqual(await styleVector(
        VECTOR_ITEM,
        style,
        async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify(result), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        },
    ), result);
    assert.equal(requests[0].url, "/api/vector-rendering/styles");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        collectionId: VECTOR_ITEM.collection,
        itemId: VECTOR_ITEM.id,
        style,
    });
});

test("vector category summary sends identity and field then validates limits", async () => {
    const requests = [];
    const summary = {
        field: "risk",
        fieldType: "str:40",
        values: [
            { value: { kind: "string", value: "high" }, count: 7 },
            { value: { kind: "string", value: "low" }, count: 3 },
        ],
        observedDistinctCount: 2,
        distinctCount: 2,
        scannedFeatureCount: 10,
        featureCount: 10,
        nullCount: 0,
        unsupportedValueCount: 0,
        complete: true,
        defaultLimit: 20,
        maximumLimit: 50,
    };

    assert.deepEqual(await summarizeVectorCategories(
        VECTOR_ITEM,
        "risk",
        async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify(summary), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        },
    ), summary);
    assert.equal(requests[0].url, "/api/vector-rendering/category-summaries");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        collectionId: VECTOR_ITEM.collection,
        itemId: VECTOR_ITEM.id,
        field: "risk",
    });
    for (const invalid of [
        { field: "other" }, { maximumLimit: 51 }, { values: [{}] },
    ]) {
        await assert.rejects(summarizeVectorCategories(
            VECTOR_ITEM, "risk",
            async () => new Response(JSON.stringify({ ...summary, ...invalid })),
        ), VectorRenderingRequestError);
    }
});

test("vector numeric classification sends bounded options and rejects invalid HTTP responses", async () => {
    const requests = [];
    const summary = {
        field: "score",
        fieldType: "float",
        method: "equal-interval",
        requestedClassCount: 3,
        actualClassCount: 3,
        classes: [
            { minimum: null, maximum: 1, count: 4 },
            { minimum: 1, maximum: 2, count: 3 },
            { minimum: 2, maximum: null, count: 2 },
        ],
        observedMinimum: 0,
        observedMaximum: 3,
        numericValueCount: 9,
        scannedFeatureCount: 10,
        featureCount: 10,
        nullCount: 1,
        unsupportedValueCount: 0,
        complete: true,
        defaultClassCount: 5,
        minimumClassCount: 2,
        maximumClassCount: 9,
    };

    assert.deepEqual(await classifyVectorNumbers(
        VECTOR_ITEM,
        "score",
        "equal-interval",
        3,
        async (url, options) => {
            requests.push({ url, options });
            return new Response(JSON.stringify(summary), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        },
    ), summary);
    assert.equal(requests[0].url, "/api/vector-rendering/numeric-classifications");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        collectionId: VECTOR_ITEM.collection,
        itemId: VECTOR_ITEM.id,
        field: "score",
        method: "equal-interval",
        classCount: 3,
    });
    // Reject malformed or mismatched HTTP replies before returning a classification.
    for (const invalid of [
        { field: "other" }, { method: "quantile" },
        { requestedClassCount: 4 }, { classes: [] },
    ]) {
        await assert.rejects(classifyVectorNumbers(
            VECTOR_ITEM, "score", "equal-interval", 3,
            async () => new Response(JSON.stringify({ ...summary, ...invalid })),
        ), VectorRenderingRequestError);
    }
});

test("vector publication preserves actionable upstream categories", async () => {
    const request = publishVector(
        VECTOR_ITEM,
        async () => new Response(JSON.stringify({
            detail: {
                category: "configuration",
                message: "The vector style is not initialized.",
            },
        }), { status: 503, headers: { "Content-Type": "application/json" } })
    );

    await assert.rejects(request, (error) => {
        assert.equal(error instanceof VectorRenderingRequestError, true);
        assert.equal(error.category, "configuration");
        assert.equal(error.message, "The vector style is not initialized.");
        return true;
    });
});


test("filtered extents send only original-source identity and accepted predicate with private upload ownership", async () => {
    const predicate = {enabled: true, match: "all", rules: [{field: "year", operator: "eq", value: 2026}]};
    for (const source of [{collectionId: "vectors", itemId: "points", path: "/private"}, {uploadId: "owned-id", path: "/private"}]) {
        const controller = new AbortController();
        const result = {matched: 1, bbox: [5, 10, 5, 10]};
        assert.deepEqual(await getVectorFilterExtent(source, predicate, controller.signal, async (url, options) => {
            assert.equal(url, "/api/vector-sampling/extent");
            assert.equal(options.signal, controller.signal);
            assert.equal(options.credentials, "same-origin");
            assert.equal(options.cache, "no-store");
            assert.deepEqual(JSON.parse(options.body), {...("uploadId" in source ? {uploadId: source.uploadId} : {collectionId: source.collectionId, itemId: source.itemId}), filter: predicate});
            assert.equal(options.headers["X-EOLab-Uploads"], "uploadId" in source ? "1" : undefined);
            return Response.json(result);
        }), result);
    }
});

test("filtered extents preserve empty success and reject malformed bounds, read failures and cancellation", async () => {
    const source = {collectionId: "vectors", itemId: "points"};
    for (const value of [{matched: 0, bbox: null}, {matched: 2, bbox: null}, {matched: 2, bbox: [-180, -90, 180, 90]}]) {
        assert.deepEqual(await getVectorFilterExtent(source, {}, undefined, async () => Response.json(value)), value);
    }
    for (const value of [null, {}, {matched: -1, bbox: null}, {matched: 1.5, bbox: null},
        {matched: 0, bbox: [0, 0, 1, 1]}, {matched: 1, bbox: [2, 0, 1, 1]},
        {matched: 1, bbox: [-181, 0, 1, 1]}, {matched: 1, bbox: [0, 2, 1, 1]},
        {matched: 1, bbox: [0, 0, 1, 91]}, {matched: 1, bbox: [0, 0, 1]}]) {
        await assert.rejects(getVectorFilterExtent(source, {}, undefined, async () => Response.json(value)), /invalid bounds/);
    }
    await assert.rejects(getVectorFilterExtent(source, {}, undefined, async () => new Response("bad")), /invalid bounds/);
    await assert.rejects(getVectorFilterExtent(source, {}, undefined, async () => Response.json({detail: "This upload is not available to this browser."}, {status: 404})), /not available/);
    await assert.rejects(getVectorFilterExtent(source, {}, undefined, async () => { throw Error("offline"); }), /connection/);
    await assert.rejects(getVectorFilterExtent(source, {}, undefined, async () => { throw new DOMException("Cancelled", "AbortError"); }), {name: "AbortError"});
});

import assert from "node:assert/strict";
import test from "node:test";
import { SavedMapApiClient, namedMapSlugFromPath, editableMapSlugFromPath, privateMapEditFromLocation, suggestMapLinkName } from "../../src/saved-map-view/api-client.js";
import { createSavedMapView } from "../../src/saved-map-view/model.js";

const view = createSavedMapView({
  viewer: { version: "0.6.0", origin: "https://viewer.example" },
  createdAt: "2026-09-23T00:00:00Z", viewport: { center: { latitude: 0, longitude: 0 }, zoom: 2 },
  basemap: "none", layers: [],
});
const mapFields = { slug: "amazon", title: "Amazon", subtitle: "Priorities", view };
const record = { ...mapFields, passwordProtected: true };
const editToken = "a".repeat(64);

test("one-layer links exchange only shareable settings with the same-site service", async () => {
  const id = "48b52c91-c1fd-4318-ab60-73820bfb48c3";
  const layer = {catalogItem: {collection: "survey", id: "regions"}, visible: true, opacity: 0.3,
    style: {kind: "vector", definition: {color: "#c02945"}}, filter: {enabled: true, match: "all",
      rules: [{field: "name", operator: "eq", value: "North"}]}};
  const calls = [];
  const client = new SavedMapApiClient(async (url, options) => {
    calls.push({url, options});
    return Response.json(options.method === "POST" ? {id} : {layer});
  });
  assert.equal(await client.createLayerLink(layer), id);
  assert.deepEqual(await client.getLinkedLayer(id), layer);
  assert.deepEqual(calls.map(call => call.url), ["/api/saved-maps/layers", `/api/saved-maps/layers/${id}`]);
  assert.deepEqual(JSON.parse(calls[0].options.body), {layer});
  assert.ok(calls.every(({options}) => options.credentials === "same-origin" && options.redirect === "error"));
  await assert.rejects(client.getLinkedLayer("incomplete"), /full link/);
  await assert.rejects(client.createLayerLink({uploadId: id}), /catalog layer or a drawing/);
  const bound = {...layer, workspaceBinding: "survey:parcels"};
  await assert.rejects(client.createLayerLink(bound));
  await assert.rejects(client.create({...mapFields, view: {...view, layers: [bound]}}));
  await assert.rejects(client.createLayerLink({...layer, filter: {rules: [{operator: "intersects", layerId: id}]}}), /Publish map/);
  assert.equal(calls.length, 2);
});

test("map passwords travel only in the same-site publication or unlock body", async () => {
  const calls = [];
  const client = new SavedMapApiClient(async (url, options) => {
    calls.push({url, options, body: JSON.parse(options.body)});
    if (url.endsWith("/unlock")) return new Response(null, {status:204});
    if (url.endsWith("/review")) return Response.json({datasets: [], password_required: false});
    return Response.json({...record, editToken});
  });
  const sharing = { confirmed: true, review_id: "d".repeat(64), password: "synthetic map password" };
  await client.review(view);
  const published = await client.create({...mapFields, sharing});
  await client.unlock("amazon", sharing.password);
  assert.deepEqual(calls.map(call => call.url), ["/api/saved-maps/review", "/api/saved-maps", "/api/saved-maps/amazon/unlock"]);
  assert.deepEqual(calls[0].body, view);
  assert.deepEqual(calls[1].body.sharing, sharing);
  assert.deepEqual(calls[2].body, {password: sharing.password});
  assert.ok(calls.every(call => call.options.credentials === "same-origin" && call.options.cache === "no-store"));
  assert.equal(published.view.sharing, undefined);
});

test("admin editing uses a separate authenticated API, fixed slug and revision", async () => {
  const calls = [];
  const client = new SavedMapApiClient(async (url, options) => {
    calls.push({ url, ...options });
    return new Response(JSON.stringify({ ...record, revision: options.method === "PUT" ? 2 : 1, passwordProtected: options.method === "GET" }));
  });
  assert.equal(editableMapSlugFromPath("/admin-eolab/maps/amazon/edit"), "amazon");
  assert.equal(editableMapSlugFromPath("/maps/amazon"), null);
  assert.equal(editableMapSlugFromPath("/?edit=amazon"), null);
  const opened = await client.getForEditing("amazon");
  assert.equal(opened.revision, 1);
  assert.equal(opened.passwordProtected, true);
  const sharing = { confirmed: true, remove_password: true, review_id: "a".repeat(64) };
  const updated = await client.update("amazon", { ...mapFields, slug: "cannot-rename", revision: 1, sharing });
  assert.equal(updated.revision, 2);
  assert.equal(updated.passwordProtected, false);
  assert.deepEqual(JSON.parse(calls[1].body).sharing, sharing);
  assert.equal(calls[0].url, "/api/admin/saved-maps/amazon");
  assert.equal(calls[1].method, "PUT");
  assert.equal(calls[1].headers["X-EOLab-Admin"], "1");
  assert.equal(JSON.parse(calls[1].body).slug, "amazon");
  assert.equal(JSON.parse(calls[1].body).revision, 1);
  const malformed = new SavedMapApiClient(async () => new Response(JSON.stringify(record)));
  await assert.rejects(malformed.getForEditing("amazon"), /revision/);
  const missingStatus = new SavedMapApiClient(async () => Response.json({...mapFields, revision: 1}));
  await assert.rejects(missingStatus.getForEditing("amazon"), /password/i);
  await assert.rejects(client.update("amazon", mapFields), /Reload/);
});

test("private editing sends the fragment as a bearer token only to its editor API", async () => {
  const location = new URL(`https://viewer.example/maps/amazon/edit#${editToken}`);
  assert.deepEqual(privateMapEditFromLocation(location), { slug: "amazon", token: editToken });
  assert.equal(privateMapEditFromLocation(new URL(`/maps/amazon#${editToken}`, location)), null);
  const incomplete = privateMapEditFromLocation(new URL(`/maps/amazon/edit?token=${editToken}`, location));
  assert.deepEqual(incomplete, { slug: "amazon", token: "" });
  const incompleteClient = new SavedMapApiClient(() => assert.fail("must not fetch"), incomplete.token);
  await assert.rejects(incompleteClient.getForEditing("amazon"), /private edit link is incomplete/);
  await assert.rejects(incompleteClient.deletePublishedMap("amazon", 1), /private edit link is incomplete/);
  const admin = new SavedMapApiClient(() => assert.fail("must not fall back to the admin API"));
  await assert.rejects(admin.deletePublishedMap("amazon", 1), /private edit link/);
  const calls = [];
  const client = new SavedMapApiClient(async (url, options) => {
    calls.push({ url, ...options });
    if (options.method === "DELETE") {
      return url.endsWith("?revision=2") ? new Response(null, {status: 204})
        : Response.json({detail: "Reload before deleting."}, {status: 409});
    }
    return Response.json({ ...record, revision: options.method === "PUT" ? 2 : 1 });
  }, privateMapEditFromLocation(location).token);
  assert.equal((await client.getForEditing("amazon")).revision, 1);
  assert.equal((await client.update("amazon", { ...mapFields, revision: 1 })).revision, 2);
  assert.deepEqual(await client.get("amazon"), mapFields);
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.url, "/api/saved-maps/amazon/edit");
    assert.equal(call.headers.Authorization, `Bearer ${editToken}`);
    assert.equal(call.headers["X-EOLab-Admin"], undefined);
  }
  assert.deepEqual(JSON.parse(calls[1].body), { ...mapFields, revision: 1 });
  assert.equal(calls[2].url, "/api/saved-maps/amazon");
  assert.equal(calls[2].headers, undefined);
  await assert.rejects(client.deletePublishedMap("amazon", 1), /Reload before deleting/);
  await client.deletePublishedMap("amazon", 2);
  const deletion = calls.at(-1);
  assert.equal(deletion.url, "/api/saved-maps/amazon/edit?revision=2");
  assert.equal(deletion.method, "DELETE");
  assert.equal(deletion.redirect, "error");
  assert.equal(deletion.cache, "no-store");
  assert.equal(deletion.credentials, "same-origin");
  assert.deepEqual(deletion.headers, {Authorization: `Bearer ${editToken}`});
  assert.equal(deletion.body, undefined);
});

test("a pasted private link opens only its own map and binds the replacement to the checked revision", async () => {
  const calls = [];
  const origin = view.viewer.origin;
  const client = new SavedMapApiClient(async (url, options) => {
    calls.push({url, ...options});
    return Response.json({...record, revision: options.method === "GET" ? 7 : 8});
  }, "b".repeat(64));
  const link = `${origin}/maps/amazon/edit#${editToken}`;
  for (const invalid of ["", "not a link", "/maps/amazon/edit", origin + "/maps/amazon",
    link.replace("viewer.example", "other.example"), link.replace("viewer.", "user@viewer."),
    link.replace("/maps", "/admin-eolab/maps"), link.replace("amazon", "a--b"),
    link.replace("#", "?token="), link.replace("#", "?other#"), link.slice(0, -1)]) {
    await assert.rejects(client.openEditLink(invalid, origin), /private edit link|link name/i);
  }
  assert.equal(calls.length, 0);
  const target = await client.openEditLink("  " + link + "  ", origin);
  assert.equal(target.settings.title, "Amazon");
  assert.equal(target.passwordProtected, true);
  assert.equal(calls.length, 1);
  const saved = await target.replace({...mapFields, slug: "other", revision: 15});
  assert.equal(saved.editToken, editToken);
  assert.deepEqual(calls.map(call => call.method), ["GET", "PUT"]);
  for (const call of calls) {
    assert.equal(call.url, "/api/saved-maps/amazon/edit");
    assert.equal(call.headers.Authorization, `Bearer ${editToken}`);
    assert.equal(call.redirect, "error");
  }
  assert.deepEqual(JSON.parse(calls[1].body), {...mapFields, revision: 7});
  await client.getForEditing("amazon");
  assert.equal(calls[2].headers.Authorization, "Bearer " + "b".repeat(64));
});

test("browser fetch is called without rebinding its receiver to the API client", async () => {
  const client = new SavedMapApiClient(function (url) {
    assert.equal(this, undefined);
    assert.equal(url, "/api/saved-maps/amazon");
    return Promise.resolve(new Response(JSON.stringify(record)));
  });
  assert.deepEqual(await client.get("amazon"), mapFields);
});

test("publish and retrieve preserve headings and provider ID through the same-site API", async () => {
  const calls = [];
  const client = new SavedMapApiClient(async (url, options) => {
    calls.push({ url, ...options });
    return options.method === "POST"
      ? Response.json({ ...record, editToken }, { status: 201 })
      : Response.json({ ...record, editToken });
  });
  assert.deepEqual(await client.create(mapFields), { ...mapFields, editToken });
  assert.deepEqual(await client.get("amazon"), mapFields);
  assert.equal(calls[0].url, "/api/saved-maps");
  assert.equal(calls[0].headers["X-EOLab-Saved-Maps"], "1");
  assert.deepEqual(JSON.parse(calls[0].body), mapFields);
  assert.equal(calls[1].url, "/api/saved-maps/amazon");
  assert.equal(calls[1].cache, "no-store");
});

test("invalid names never request paths and malformed named routes stay in viewer mode", async () => {
  const client = new SavedMapApiClient(() => assert.fail("must not fetch"));
  for (const slug of ["", "a/b", "../secret", "Upper", "bad--name", "x".repeat(81)]) {
    await assert.rejects(client.get(slug), /Link name/);
  }
  assert.equal(namedMapSlugFromPath("/"), null);
  assert.equal(namedMapSlugFromPath("/maps/amazon/"), "amazon");
  assert.equal(namedMapSlugFromPath("/maps/"), "");
  assert.equal(namedMapSlugFromPath("/maps/a/b"), "a/b");
  assert.equal(suggestMapLinkName("  Per\u00fa & Brazil!  "), "peru-brazil");
});

test("duplicate, missing, full and unavailable responses retain actionable errors", async () => {
  for (const status of [404, 409, 503]) {
    const client = new SavedMapApiClient(async () => new Response(JSON.stringify({ detail: `Problem ${status}` }), { status }));
    await assert.rejects(client.get("amazon"), new RegExp(`Problem ${status}`));
  }
  const invalid = new SavedMapApiClient(async () => new Response("<html>proxy error</html>", { status: 502 }));
  await assert.rejects(invalid.get("amazon"), /unreadable response/);
});

test("retrieval rejects oversized responses, wrong identities and invalid documents", async () => {
  for (const [body, error] of [
    ["x".repeat(530000), /size limit/],
    [JSON.stringify({ ...record, slug: "other" }), /different map/],
    [JSON.stringify({ ...record, view: { ...view, basemap: "https://secret-key.example" } }), /basemap/],
  ]) {
    const client = new SavedMapApiClient(async () => new Response(body));
    await assert.rejects(client.get("amazon"), error);
  }
});

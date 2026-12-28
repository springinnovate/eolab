import test from "node:test";
import assert from "node:assert/strict";
import { AnnotationSessionsController } from "../../src/annotation-sessions/controller.js";
import { AnnotationSessionsApi } from "../../src/annotation-sessions/api.js";

const ID = "11111111-1111-4111-8111-111111111111";
/** @return {Object} One shared layer with two independent contributors. */
function snapshot() {
    return { id: ID, name: "Watersheds", contributorId: "me", joinCode: "ABCDEFGH",
        contributors: [{ id: "me", name: "Rich", color: "#FFBE0B" }, { id: "other", name: "Maria", color: "#FB5607" }], layers: [] };
}
/** @param {Function} request API boundary. @return {Object} Controller and observable layer state. */
function setup(request = async () => snapshot()) {
    const local = []; const events = []; const stored = new Map();
    const view = { busy() {}, connected() {}, showLayers: layers => events.push(["memberships", layers]),
        syncMapActions: retained => events.push(["retained", retained]), libraryMessage: text => events.push(["library", text]),
        open: (...args) => events.push(["open", ...args]), message: text => events.push(["error", text]) };
    const controller = new AnnotationSessionsController({ document: {}, api: { request }, getLayers: () => local,
        saveLocalLayers: async () => {},
        isLayerOnMap: id => local.some(layer => layer.id === id),
        createLayer: async (name, collection, options = {}) => {
            const existing = local.find(layer => layer.id === options.localId);
            if (existing) { if (options.replacePolygons) existing.collection = structuredClone(collection); return existing.id; }
            const id = `local-${local.length}`; local.push({ id, collection: structuredClone(collection) }); return id;
        },
        drawAfterJoining: id => events.push(["draw", id]),
        present: (id, data) => events.push(["display", id, data]), revealLayer: id => events.push(["reveal", id]),
        storage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) }, createView: () => view });
    return { controller, local, events, stored };
}
/** @param {Object} controller Controller under test. @return {void} Attach a known contributor binding. */
function bind(controller) {
    controller.bindings.set("local", { localId: "local", sessionId: ID, contributorId: "me", revision: 0, remote: new Map(), retryDelay: 0 });
}

test("memberships stay off-map until added, reuse cached edits, and stop refreshing when removed", async () => {
    const requests = [];
    const reference = { id: ID, name: "Watersheds", joinCode: "ABCDEFGH" };
    const { controller, local, events, stored } = setup(async (path, method, body) => {
        requests.push([path, method, body]);
        if (path === "") return [reference];
        if (method === "PUT") return { revision: 2 };
        return snapshot();
    });
    const attached = new Set();
    controller.isLayerOnMap = id => attached.has(id);
    const create = controller.createLayer;
    controller.createLayer = async (...args) => { const id = await create(...args); attached.add(id); return id; };
    local.push({ id: "cached", collection: { type: "FeatureCollection", name: "Watersheds", features: [{ properties: { name: "Unsent edit" } }] } });
    stored.set("eolab-shared-annotation-layers-v1", JSON.stringify([{ sessionId: ID, localId: "cached", contributorId: "me", revision: 1 }]));
    try {
        await controller.start({ restoreBindings: false, refreshImmediately: false });
        assert.deepEqual(controller.bookmarkedLayerIds(), ["cached"]);
        await controller.showYourLayers();
        assert.deepEqual(requests.map(([path]) => path), [""]);
        assert.equal(events.find(([event]) => event === "retained")[1].has(ID), false);
        assert.equal(attached.size, 0);
        await Promise.all([controller.addJoinedLayer(reference), controller.addJoinedLayer(reference)]);
        assert.deepEqual([...attached], ["cached"]);
        assert.equal(local.length, 1);
        const upload = requests.find(([, method]) => method === "PUT")[2];
        assert.equal(upload.collection.features[0].properties.name, "Unsent edit");
        assert.equal(upload.revision, 1);
        assert.equal(requests.some(([, method]) => method === "POST"), false);
        assert.equal(requests.filter(([path]) => path.startsWith("/invitations/")).length, 1);
        await controller.showYourLayers();
        assert.equal(events.filter(([event]) => event === "retained").at(-1)[1].has(ID), true);
        attached.clear();
        const count = requests.length;
        await controller.refresh();
        assert.equal(requests.length, count, "cached off-map data does not cause polling or uploads");
        await controller.showYourLayers();
        assert.equal(events.filter(([event]) => event === "retained").at(-1)[1].has(ID), false);
        controller.bindings.clear();
        await controller.connect("join", reference.joinCode, "Rich");
        assert.equal(local.length, 1, "entering a known code also reuses the inactive bookmark");
        assert.equal(local[0].collection.features[0].properties.name, "Unsent edit");
        assert.deepEqual([...attached], ["cached"]);
        assert.equal(requests.filter(([, method]) => method === "PUT").at(-1)[2].revision, 2);
    } finally { controller.destroy(); }
});

test("membership loading reports empty and failed requests without attaching layers", async () => {
    const { controller, local, events } = setup(async () => []);
    try {
        await controller.showYourLayers();
        assert.match(events.at(-1)[1], /No shared layers joined/);
        controller.api.request = async () => { throw new Error("Offline"); };
        await controller.showYourLayers();
        assert.match(events.at(-1)[1], /Could not load shared layers\. Offline/);
        assert.equal(controller.connecting, false);
        assert.equal(local.length, 0);
    } finally { controller.destroy(); }
});

test("Add and Join recover only this contributor's pending removal and keep unsent edits", async () => {
    for (const mode of ["add", "join"]) {
        const writes = [];
        const { controller, local } = setup(async (_path, method, body) => {
            if (method === "PUT") { writes.push(body); return {revision: 3}; }
            return snapshot();
        });
        bind(controller);
        controller.bindings.get("local").revision = 2;
        const restored = [];
        controller.restoreLayer = async id => {
            restored.push(id);
            local.push({id, collection: {type: "FeatureCollection", name: "Watersheds",
                features: [{properties: {name: "Pending edits"}}]}});
            return true;
        };
        try {
            if (mode === "add") await controller.addJoinedLayer({id: ID, joinCode: "ABCDEFGH"});
            else await controller.connect("join", "ABCDEFGH", "Rich");
            assert.deepEqual(restored, ["local"]);
            assert.deepEqual(local.map(layer => layer.id), ["local"]);
            assert.equal(writes[0].revision, 2);
            assert.equal(writes[0].collection.features[0].properties.name, "Pending edits");
        } finally { controller.destroy(); }
    }
});

test("a visitor or another contributor cannot recover this browser's removed contribution", async () => {
    for (const contributorId of [null, "other"]) {
        const {controller, local} = setup(async (_path, method) =>
            method === "PUT" ? {revision: 1} : {...snapshot(), contributorId});
        bind(controller);
        const restored = [];
        controller.restoreLayer = async id => { restored.push(id); return true; };
        try {
            const id = await controller.openMapReference({id: ID, joinCode: "ABCDEFGH"});
            assert.deepEqual(restored, []);
            assert.equal(id, local[0].id);
            assert.notEqual(id, "local");
            assert.deepEqual(local[0].collection.features, []);
        } finally { controller.destroy(); }
    }
});

test("renaming uses the existing profile endpoint and preserves membership and polygons", async () => {
    const metadata = snapshot(); const calls = [];
    const { controller, local, events } = setup(async (path, method, body) => {
        calls.push([path, method, body]);
        if (method === "PATCH") { metadata.contributors[0].name = body.name; return { name: body.name }; }
        return structuredClone(metadata);
    });
    try {
        bind(controller);
        const binding = controller.bindings.get("local"); binding.snapshot = snapshot();
        const collection = { type: "FeatureCollection", name: "Watersheds", features: [{ properties: { name: "Keep my polygon" } }] };
        local.push({ id: "local", collection }); binding.sent = JSON.stringify(collection);
        const before = structuredClone(local);
        controller.editContributorName("local");
        assert.deepEqual(events.at(-1), ["open", "rename", "local", "Rich"]);
        await controller.renameContributor("local", "Richard");
        assert.deepEqual(calls[0], [`/${ID}/profile`, "PATCH", { name: "Richard" }]);
        assert.equal(events.filter(event => event[0] === "display").at(-1)[2].contributors.find(person => person.own).name, "Richard");
        assert.equal(binding.contributorId, "me");
        assert.equal(binding.snapshot.contributors[0].color, "#FFBE0B");
        assert.deepEqual(local, before);
        assert.equal(calls.some(([, method]) => method === "PUT" || method === "POST"), false);
    } finally { controller.destroy(); }
});

test("duplicate names do not create a polygon revision conflict or change the current name", async () => {
    const { controller, events } = setup(async () => { throw Object.assign(new Error("That name is already used"), { status: 409 }); });
    try {
        bind(controller); const binding = controller.bindings.get("local"); binding.snapshot = snapshot();
        await controller.renameContributor("local", "Maria");
        assert.deepEqual(events.at(-1), ["error", "That name is already used"]);
        assert.equal(binding.snapshot.contributors[0].name, "Rich");
        assert.equal(binding.conflict, undefined);
        assert.equal(controller.connecting, false);
        binding.contributorId = null;
        const count = events.length;
        controller.editContributorName("local");
        await controller.renameContributor("local", "Visitor");
        assert.equal(events.length, count, "unjoined visitors cannot rename contributors");
    } finally { controller.destroy(); }
});

test("invited visitors see live polygons without joining; first drawing joins only that layer", async () => {
    const metadata = snapshot(); metadata.contributorId = null;
    metadata.layers = [{ contributorId: "other", layerId: ID, revision: 1, polygonCount: 1 }];
    const calls = []; let rejectName = true;
    const context = setup(async (path, method, body) => {
        calls.push([path, method, body]);
        if (path === "/join") {
            if (rejectName) throw Object.assign(new Error("That name is already used"), { status: 409 });
            metadata.contributorId = "me";
        }
        if (path.includes("/contributors/")) return { revision: metadata.layers[0].revision,
            collection: { type: "FeatureCollection", features: [{ properties: { name: "Remote" } }] } };
        if (method === "PUT") return { revision: 1 };
        return structuredClone(metadata);
    });
    const { controller, events, local } = context;
    try {
        await controller.start({ restoreBindings: false });
        const id = await controller.openMapReference({ id: ID, joinCode: "ABCDEFGH" });
        assert.equal(local.length, 1);
        assert.equal(local[0].collection.features.length, 0);
        assert.equal(calls.some(([, method]) => method === "POST" || method === "PUT"), false);
        assert.equal(events.find(e => e[0] === "display")[2].sessionId, ID, "loading invitations expose stable layer identity");
        assert.equal(events.filter(e => e[0] === "display").at(-1)[2].sessionId, ID, "read-only visitors receive the shared identity");
        assert.equal(events.filter(e => e[0] === "display").at(-1)[2].collections.length, 1);
        metadata.layers[0].revision = 2;
        await controller.refresh();
        assert.equal(calls.filter(([path]) => path.includes("/contributors/")).length, 2, "changed polygons are fetched live");
        assert.equal(controller.requestDrawing(id), false);
        assert.deepEqual(events.at(-1), ["open", "contribute", id, "ABCDEFGH"]);
        await controller.connect("contribute", "ABCDEFGH", "Taken", id);
        assert.match(events.at(-1)[1], /already used/);
        assert.equal(controller.getMapReference(id).joinCode, "ABCDEFGH");
        rejectName = false;
        await controller.connect("contribute", "ABCDEFGH", "New contributor", id);
        assert.equal(local.length, 1, "joining upgrades the same layer");
        assert.deepEqual(events.at(-1), ["draw", id]);
        assert.equal(controller.requestDrawing(id), true);
        const upload = calls.find(([, method]) => method === "PUT");
        assert.equal(upload[2].collection.features.length, 0, "remote polygons never become this contributor's work");
    } finally { controller.destroy(); }
});

test("saved-map restoration reuses own unsent edits and preserves unrelated bookmarks", async () => {
    const metadata = snapshot(); metadata.layers = [{ contributorId: "me", layerId: ID, revision: 3, polygonCount: 1 }];
    const calls = [];
    const { controller, local, stored } = setup(async (path, method, body) => {
        calls.push([path, method, body]);
        if (path.includes("/contributors/")) return { revision: 3, collection: { type: "FeatureCollection", name: "Watersheds", features: [{ properties: { name: "Server" } }] } };
        if (method === "PUT") return { revision: 4 };
        return structuredClone(metadata);
    });
    local.push({ id: "mine", collection: { type: "FeatureCollection", name: "Watersheds", features: [{ properties: { name: "Unsent edit" } }] } });
    local.push({ id: "unrelated", collection: { features: [] } });
    const privateBinding = { localId: "unrelated", sessionId: "22222222-2222-4222-8222-222222222222", contributorId: "private", revision: 9 };
    stored.set("eolab-shared-annotation-layers-v1", JSON.stringify([privateBinding, { localId: "mine", sessionId: ID, contributorId: "me", revision: 3 }]));
    try {
        await controller.start({ restoreBindings: false });
        assert.equal(calls.length, 0);
        assert.equal(await controller.openMapReference({ id: ID, joinCode: "ABCDEFGH" }), "mine");
        assert.equal(calls.some(([path]) => path.includes(privateBinding.sessionId)), false);
        assert.equal(local[0].collection.features[0].properties.name, "Unsent edit");
        assert.equal(calls.find(([, method]) => method === "PUT")[2].revision, 3);
        assert.deepEqual(JSON.parse([...stored.values()][0]).find(b => b.localId === "unrelated"), privateBinding);
        const before = structuredClone(local);
        assert.equal(await controller.openMapReference({ id: ID, joinCode: "ABCDEFGH" }), "mine");
        assert.deepEqual(local, before, "restore never replaces contributions");
        assert.equal(calls.some(([path]) => path === "/join"), false, "returning contributors need no prompt or new membership");
        assert.deepEqual(controller.getMapReference("mine"), { id: ID, joinCode: "ABCDEFGH" });
    } finally { controller.destroy(); }
});

test("reopening saved polygons acknowledges only the matching revision and content despite new device IDs", async () => {
    for (const restore of ["invitation", "join", "bookmark", "note during restore", "reshaped", "stale",
        "join after recovery", "join after ordinary upload", "join with older drawings"]) {
        const metadata = snapshot();
        metadata.layers = [{ contributorId: "me", layerId: ID, revision: 3, polygonCount: 1 }];
        const collection = { type: "FeatureCollection", name: metadata.name, features: [{
            type: "Feature", id: "server", geometry: { type: "Polygon", coordinates: [[[0, 0], [2, 0], [1, 2], [0, 0]]] },
            properties: { name: "Alder grove", note: "3 trees" },
        }] };
        const writes = [];
        const { controller, local, events, stored } = setup(async (path, method, body) => {
            if (method === "PUT") {
                writes.push(body);
                if (body.revision !== 3) throw Object.assign(new Error("Changed in another tab"), { status: 409 });
                return { revision: 4 };
            }
            if (path.includes("/contributors/")) return { revision: 3, collection: structuredClone(collection) };
            return structuredClone(metadata);
        });
        const delayedJoin = restore.startsWith("join ");
        const cachedRevision = delayedJoin || restore === "stale" ? 2 : 3;
        const revision = restore === "join after recovery" ? 3 : cachedRevision;
        const key = "eolab-shared-annotation-layers-v1";
        if (delayedJoin || ["bookmark", "reshaped", "stale"].includes(restore)) {
            stored.set(key, JSON.stringify([{ localId: "mine", sessionId: ID, contributorId: "me", revision: cachedRevision }]));
            local.push({ id: "mine", collection: structuredClone(collection), deviceRevision: 8 });
            local[0].collection.features[0].id = "device";
            if (restore === "reshaped") local[0].collection.features[0].geometry.coordinates[0][1][0] = 4;
        }
        const create = controller.createLayer;
        controller.createLayer = async (...args) => {
            const id = await create(...args);
            const polygon = local[0].collection.features[0];
            polygon.id = "device";
            if (restore === "note during restore") polygon.properties.note = "4 trees";
            return id;
        };
        try {
            await controller.start({ restoreBindings: false, refreshImmediately: false });
            if (delayedJoin) {
                const [bookmark] = JSON.parse(stored.get(key));
                const updated = {...bookmark, revision: 3};
                if (restore !== "join after ordinary upload") updated.recoveryDeviceRevision = restore === "join after recovery" ? 8 : 9;
                stored.set(key, JSON.stringify([updated]));
            }
            if (restore === "join" || delayedJoin) await controller.connect("join", metadata.joinCode, "Rich");
            else await controller.openMapReference({ id: ID, joinCode: metadata.joinCode });
            await controller.refresh();
            if (["invitation", "join", "bookmark", "join after recovery"].includes(restore)) {
                assert.deepEqual(writes, [], restore);
                assert.equal(JSON.parse(stored.get(key))[0].revision, 3);
                assert.equal(events.filter(event => event[0] === "display").at(-1)[2].confirmed, true);
                local[0].collection.features[0].properties.note = "5 trees";
                await controller.refresh();
            }
            assert.deepEqual(writes, [{ revision, collection: local[0].collection }], restore);
            if (restore === "stale") assert.equal(JSON.parse(stored.get(key))[0].revision, 2);
        } finally { controller.destroy(); }
    }
});

test("multiple saved references stay independent and unavailable or obsolete invitations attach nothing", async () => {
    const secondId = "22222222-2222-4222-8222-222222222222";
    const context = setup(async path => {
        if (path.includes("MISSINGX")) throw new Error("This shared annotation layer is unavailable.");
        return { ...snapshot(), id: path.includes(secondId) ? secondId : ID, contributorId: null,
            joinCode: path.includes(secondId) ? "BCDEFGHJ" : "ABCDEFGH" };
    });
    try {
        await context.controller.start({ restoreBindings: false });
        await context.controller.openMapReference({ id: ID, joinCode: "ABCDEFGH" }, () => false);
        assert.equal(context.local.length, 0);
        await assert.rejects(context.controller.openMapReference({ id: ID, joinCode: "MISSINGX" }), /unavailable/);
        assert.equal(context.local.length, 0);
        const first = await context.controller.openMapReference({ id: ID, joinCode: "ABCDEFGH" });
        const second = await context.controller.openMapReference({ id: secondId, joinCode: "BCDEFGHJ" });
        assert.notEqual(first, second);
        context.controller.requestDrawing(first);
        assert.deepEqual(context.events.at(-1), ["open", "contribute", first, "ABCDEFGH"]);
        context.controller.requestDrawing(second);
        assert.deepEqual(context.events.at(-1), ["open", "contribute", second, "BCDEFGHJ"]);
    } finally { context.controller.destroy(); }
});

test("shared color changes update presentation without downloading or uploading unchanged polygons", async () => {
    const metadata = snapshot(); const calls = [];
    metadata.layers = [{ contributorId: "other", layerId: ID, revision: 1, polygonCount: 1 }];
    const { controller, events } = setup(async (path, method, body) => {
        calls.push([path, method]);
        if (method === "PATCH") { metadata.contributors[0].color = body.color; return { color: body.color }; }
        if (method === "PUT") return { revision: 1 };
        if (path.includes("/contributors/")) return { revision: 1, collection: { features: [{ properties: { name: "Other" } }] } };
        return structuredClone(metadata);
    });
    try {
        await controller.connect("join", "ABCDEFGH", "Rich"); calls.length = 0;
        await controller.setContributorColor("local-0", "#123456");
        metadata.contributors[1].color = "#987654";
        await controller.refresh();
        assert.equal(calls.filter(([, method]) => method === "PATCH").length, 1);
        assert.equal(calls.filter(([path, method]) => path.includes("/contributors/") || method === "PUT").length, 0);
        const display = events.filter(e => e[0] === "display").at(-1)[2];
        assert.deepEqual(display.contributors.map(p => p.color), ["#123456", "#987654"]);
        assert.equal(display.collections[0].features[0].properties.contributorId, "other");
    } finally { controller.destroy(); }
});

test("a new color chosen during a pending request survives the older reply and reload bookmarks", async () => {
    const metadata = snapshot(); let release; const sent = [];
    const { controller, stored, events } = setup(async (_path, method, body) => {
        if (method === "PUT") return { revision: 1 };
        if (method === "PATCH") {
            sent.push(body.color);
            if (sent.length === 1) await new Promise(resolve => { release = resolve; });
            metadata.contributors[0].color = body.color; return { color: body.color };
        }
        return structuredClone(metadata);
    });
    try {
        await controller.connect("join", "ABCDEFGH", "Rich");
        const first = controller.setContributorColor("local-0", "#111111");
        await new Promise(resolve => setImmediate(resolve));
        const second = controller.setContributorColor("local-0", "#222222");
        assert.equal(events.at(-1)[2].colorStatus, "pending");
        assert.equal(JSON.parse([...stored.values()][0])[0].pendingColor, "#222222");
        release(); await Promise.all([first, second]);
        assert.equal(events.filter(e => e[0] === "display").at(-1)[2].contributors[0].color, "#222222");
        await controller.refresh();
        assert.deepEqual(sent, ["#111111", "#222222"]);
        assert.equal(JSON.parse([...stored.values()][0])[0].pendingColor, undefined);
        assert.equal(events.filter(e => e[0] === "display").at(-1)[2].colorStatus, null);
    } finally { controller.destroy(); }
});

test("an interrupted color update is retained for reload and retried without affecting other layers", async () => {
    const first = setup(async (_path, method) => {
        if (method === "PATCH") throw new Error("Offline");
        return method === "PUT" ? { revision: 1 } : snapshot();
    });
    try {
        await first.controller.connect("join", "ABCDEFGH", "Rich");
        await first.controller.setContributorColor("local-0", "#123abc");
        assert.match(first.events.at(-1)[2].status, /Offline/);
        assert.equal(first.events.at(-1)[2].colorStatus, "retrying");
        assert.deepEqual(first.events.at(-1)[2].contributors.map(person => person.color), ["#123abc", "#FB5607"]);
        const writes = [];
        const restored = setup(async (path, method, body) => {
            if (method === "PATCH") { writes.push([path, body]); return body; }
            return method === "PUT" ? { revision: 1 } : snapshot();
        });
        restored.local.push(...structuredClone(first.local));
        for (const [key, value] of first.stored) restored.stored.set(key, value);
        try {
            await restored.controller.start();
            assert.deepEqual(writes, [[`/${ID}/color`, { color: "#123abc" }]]);
            assert.equal(restored.events.filter(e => e[0] === "display").at(-1)[2].contributors[0].color, "#123abc");
            assert.equal(restored.events.filter(e => e[0] === "display").at(-1)[2].colorStatus, null);
        } finally { restored.controller.destroy(); }
    } finally { first.controller.destroy(); }
});

test("creator and joiner both receive one layer and automatically see all shared contributions", async () => {
    for (const mode of ["create", "join"]) {
        const metadata = snapshot(); metadata.layers = [{ contributorId: "other", layerId: ID, revision: 1, polygonCount: 1 }];
        const writes = [];
        const { controller, local, events } = setup(async (path, method, body) => {
            if (path === "" && method !== "POST") return writes.length ? [metadata] : [];
            if (method === "PUT") { writes.push(body); return { revision: 1 }; }
            if (path.includes("/contributors/")) return { revision: 1, collection: { type: "FeatureCollection", features: [{ id: "polygon", properties: { name: "River" } }] } };
            return structuredClone(metadata);
        });
        try {
            await controller.showYourLayers();
            assert.match(events.at(-1)[1], /No shared layers joined/);
            await controller.connect(mode, "ABCDEFGH", "Rich");
            assert.equal(local.length, 1);
            assert.equal(events.filter(([event]) => event === "memberships").at(-1)[1][0]?.id, ID);
            assert.equal(events.filter(([event]) => event === "retained").at(-1)[1].get(ID), local[0].id);
            assert.equal(events.filter(([event]) => event === "library").at(-1)[1], "");
            assert.equal(events.find(event => event[0] === "display")[2].sessionId, ID, "sharing begins with the server identity");
            const data = events.filter(event => event[0] === "display").at(-1)[2];
            assert.equal(data.sessionId, ID);
            assert.equal(data.collections.length, 1); assert.equal(data.contributors[1].polygonCount, 1);
            assert.equal(writes[0].collection.features.length, 0, "other contributors are never uploaded as mine");
            await controller.connect("join", "ABCDEFGH", "Rich");
            assert.equal(local.length, 1, "rejoining does not duplicate the existing layer");
        } finally { controller.destroy(); }
    }
});

test("restored shared layers retain export identity through missing metadata and recovery", async () => {
    let offline = true;
    const { controller, local, stored, events } = setup(async (_path, method) => {
        if (offline) throw new Error("Network interrupted");
        return method === "PUT" ? { revision: 1 } : snapshot();
    });
    local.push({ id: "cached-local", collection: { type: "FeatureCollection", name: "Watersheds", features: [] } });
    stored.set("eolab-shared-annotation-layers-v1", JSON.stringify([
        { localId: "cached-local", sessionId: ID, contributorId: "me", revision: 0 },
    ]));
    try {
        await controller.start();
        const failed = events.filter(event => event[0] === "display").at(-1)[2];
        assert.equal(failed.sessionId, ID, "the bookmark supplies identity before any snapshot is available");
        assert.equal(failed.error, true);
        assert.deepEqual(failed.contributors, []);
        offline = false;
        controller.bindings.get("cached-local").nextAttempt = 0;
        await controller.refresh();
        const recovered = events.filter(event => event[0] === "display").at(-1)[2];
        assert.equal(recovered.sessionId, ID);
        assert.equal(recovered.error, false);
        assert.equal(recovered.contributors.length, 2);
    } finally { controller.destroy(); }
});

test("blocked browser storage reports unavailable shared layers without stopping map startup", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const messages = [];
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true, get: () => { throw new DOMException("Storage blocked", "SecurityError"); },
    });
    try {
        const controller = new AnnotationSessionsController({
            createView: () => ({ message: text => messages.push(text) }),
        });
        await controller.start({ refreshImmediately: false });
        assert.deepEqual(messages, ["Could not restore shared layers: Storage blocked"]);
        assert.throws(() => controller.saveBindings(), /Storage blocked/);
    } finally {
        if (original) Object.defineProperty(globalThis, "localStorage", original);
        else delete globalThis.localStorage;
    }
});

test("local storage failures prevent create, join and contribute requests and remain visible in the dialog", async () => {
    for (const mode of ["create", "join", "contribute"]) {
        for (const message of ["Saved polygons could not be opened", "Browser storage is full"]) {
            const requests = [];
            const { controller, local, events, stored } = setup(async (...args) => { requests.push(args); return snapshot(); });
            controller.saveLocalLayers = async () => { throw new Error(message); };
            try {
                await controller.connect(mode, "ABCDEFGH", "Rich");
                assert.deepEqual(requests, []);
                assert.equal(local.length, 0);
                assert.equal(stored.size, 0);
                assert.deepEqual(events.at(-1), ["error", message]);
                assert.equal(controller.connecting, false);
            } finally { controller.destroy(); }
        }
    }
});

test("create, join and contribute wait for the local save before contacting the server", async () => {
    for (const mode of ["create", "join", "contribute"]) {
        const requests = [];
        const { controller, local, events } = setup(async (path, method, body) => {
            requests.push([path, method, body]);
            return method === "PUT" ? { revision: 1 } : snapshot();
        });
        let finishSaving;
        controller.saveLocalLayers = () => new Promise(resolve => { finishSaving = resolve; });
        try {
            const connecting = controller.connect(mode, "ABCDEFGH", "Rich");
            assert.deepEqual(requests, []);
            finishSaving();
            await connecting;
            assert.deepEqual(requests[0], [mode === "create" ? "" : "/join", "POST", mode === "create"
                ? { name: "ABCDEFGH", contributorName: "Rich" } : { joinCode: "ABCDEFGH", contributorName: "Rich" }]);
            assert.equal(local.length, 1);
            assert.ok(events.some(event => event[0] === "reveal"));
            if (mode === "contribute") assert.deepEqual(events.at(-1), ["draw", "local-0"]);
        } finally { controller.destroy(); }
    }
});

test("closing while local polygons are saving prevents the create request", async () => {
    const requests = [];
    const { controller, local } = setup(async (...args) => { requests.push(args); return snapshot(); });
    let finishSaving;
    controller.saveLocalLayers = () => new Promise(resolve => { finishSaving = resolve; });
    const connecting = controller.connect("create", "Watersheds", "Rich");
    controller.destroy();
    finishSaving();
    await connecting;
    assert.deepEqual(requests, []);
    assert.equal(local.length, 0);
});

test("failed joins create no layer and preserve the server's duplicate-name message", async () => {
    const { controller, local, events } = setup(async () => { throw new Error("That name is already used"); });
    try { await controller.connect("join", "ABCDEFGH", "Rich"); assert.equal(local.length, 0); assert.deepEqual(events.at(-1), ["error", "That name is already used"]); }
    finally { controller.destroy(); }
});

test("changed contributor names refresh authorship without downloading unchanged geometry", async () => {
    const metadata = snapshot();
    metadata.layers = [{ contributorId: "other", layerId: ID, revision: 1, polygonCount: 1 }];
    let downloads = 0;
    const { controller, events } = setup(async (path, method) => {
        if (method === "PUT") return { revision: 1 };
        if (path.includes("/contributors/")) {
            downloads++;
            return { revision: 1, collection: { type: "FeatureCollection", features: [{ properties: { name: "River" } }] } };
        }
        return structuredClone(metadata);
    });
    try {
        await controller.connect("join", "ABCDEFGH", "Rich");
        metadata.contributors[1].name = "Maria Updated";
        await controller.refresh();
        assert.equal(downloads, 1);
        assert.equal(events.filter(event => event[0] === "display").at(-1)[2].collections[0].features[0].properties.contributor, "Maria Updated");
    } finally { controller.destroy(); }
});

test("a delayed reply cannot confirm an intervening polygon or rename", async () => {
    let uploads = 0;
    const {controller, local, events} = setup(async (_path, method) => {
        if (method !== "PUT") return snapshot();
        if (++uploads === 1) {
            local[0] = structuredClone(local[0]);
            local[0].collection.features[0].properties.name = "South bank";
        }
        return {revision: uploads};
    });
    local.push({id: "local", collection: {type: "FeatureCollection", name: "Watersheds",
        features: [{id: "first", properties: {name: "Polygon 1"}}]}});
    bind(controller);
    try {
        await controller.refresh();
        assert.equal(events.filter(event => event[0] === "display").at(-1)[2].confirmed, false);
        await controller.refresh();
        assert.equal(events.filter(event => event[0] === "display").at(-1)[2].confirmed, true);
        assert.equal(uploads, 2);
    } finally { controller.destroy(); }
});

test("lost replies retry the same revision; conflicts preserve edits and stop automatic writes", async () => {
    let count = 0; const writes = [];
    const { controller, local, events } = setup(async (_path, method, body) => {
        if (method === "PATCH") return body;
        if (method !== "PUT") return snapshot();
        writes.push(structuredClone(body)); count++;
        if (count === 1) throw new Error("Network interrupted");
        if (count === 3) throw Object.assign(new Error("Changed in another tab"), { status: 409 });
        return { revision: 1 };
    });
    local.push({ id: "local", collection: { type: "FeatureCollection", name: "Watersheds", features: [] } }); bind(controller);
    try {
        await controller.refresh();
        local[0].collection.features.push({ id: "new" });
        await controller.refresh();
        assert.deepEqual(writes[0], writes[1]);
        await controller.refresh();
        const warning = events.at(-1)[2];
        assert.match(warning.status, /this device only/);
        assert.match(warning.status, /Download/);
        assert.doesNotMatch(warning.status, /rejoin|reload/);
        assert.equal(warning.error, true);
        assert.equal(warning.canRecover, true, "a blocked upload offers recovery alongside Download");
        assert.equal(warning.confirmed, false);
        await controller.refresh();
        assert.equal(events.at(-1)[2].status, warning.status);
        await controller.setContributorColor("local", "#228855");
        const savingColor = events.at(-2)[2];
        assert.match(savingColor.status, /Saving color/);
        assert.ok(savingColor.status.includes(warning.status));
        assert.equal(savingColor.error, true);
        assert.equal(events.at(-1)[2].status, warning.status);
        assert.equal(count, 3); assert.equal(local[0].collection.features.length, 1);
        assert.equal(controller.bindings.get("local").conflict, true);
    } finally { controller.destroy(); }
});

test("resume sharing reads my current revision, skips the rejected upload and sends only my next edit", async t => {
    const writes = [];
    const own = { contributorId: "me", layerId: ID, revision: 4, polygonCount: 1 };
    const saved = { type: "FeatureCollection", name: "Watersheds", features: [{id: "server", properties: {name: "Server ridge"}}] };
    const { controller, local, events, stored } = setup(async (path, method, payload) => {
        if (method === "PUT") {
            writes.push(structuredClone(payload));
            if (!payload.revision) throw Object.assign(new Error("Stale"), {status: 409});
            return {revision: 5};
        }
        if (path === "/" + ID) return {...snapshot(), layers: [own]};
        assert.equal(path, "/" + ID + "/contributors/me/layers/" + ID);
        return {revision: 4, collection: saved};
    });
    t.after(() => controller.destroy());
    local.push({id: "local", collection: {type: "FeatureCollection", name: "Watersheds", features: []}});
    bind(controller);
    const copies = [];
    controller.recoverLayer = async (id, collection, current) => {
        assert.equal(current(), true);
        assert.equal(id, "local");
        copies.push(local[0].collection);
        local[0] = {id, collection: structuredClone(collection)};
        local[0].collection.features[0].id = "local-id";
    };
    await controller.refresh();
    controller.requestRecovery("local");
    assert.deepEqual(events.at(-1), ["open", "recover", "local", "Watersheds"]);
    assert.equal(copies.length, 0);
    await controller.recover("local");
    assert.equal(copies.length, 1);
    assert.equal(JSON.parse(stored.get("eolab-shared-annotation-layers-v1"))[0].revision, 4);
    await controller.refresh();
    assert.equal(events.at(-1)[2].canRecover, false);
    assert.equal(writes.length, 1, "recovery must not resubmit either version");
    local[0].collection.features[0].properties.name = "Edited after recovery";
    await controller.refresh();
    assert.deepEqual(writes.map(write => write.revision), [0, 4]);
    assert.equal(writes.at(-1).collection.features[0].properties.name, "Edited after recovery");
});

for (const change of ["access", "revision", "drawing", "removed", "session", "closed"]) {
    test(`recovery cannot replace local edits after a change to ${change}`, async t => {
        const own = {contributorId: "me", layerId: ID, revision: 3, polygonCount: 0};
        const data = {revision: 3, collection: {type: "FeatureCollection", name: "Watersheds", features: []}};
        let replaced = 0, reads = 0, uploads = 0;
        const {controller, local, stored, events} = setup(async (path, method) => {
            if (method === "PUT") {
                uploads++;
                throw Object.assign(new Error("Stale"), {status: 409});
            }
            if (path === "/" + ID) {
                reads++;
                return {...snapshot(), contributorId: change === "access" && reads === 3 ? null : "me", layers: [{...own}]};
            }
            if (change === "revision") own.revision++;
            if (change === "drawing") local[0] = structuredClone(local[0]);
            if (change === "removed") controller.isLayerOnMap = () => false;
            if (change === "session") bind(controller);
            if (change === "closed") controller.destroy();
            return data;
        });
        t.after(() => controller.destroy());
        local.push({id: "local", collection: {name: "Watersheds", features: [{id: "mine"}]}});
        bind(controller);
        controller.recoverLayer = async () => { replaced++; };
        await controller.refresh();
        controller.requestRecovery("local");
        await controller.recover("local");
        assert.equal(uploads, 1);
        assert.equal(replaced, 0);
        assert.equal(stored.size, 0);
        assert.equal(local[0].collection.features[0].id, "mine");
        if (change !== "closed") assert.equal(events.at(-1)[0], "error");
    });
}

test("retrying a failed recovery bookmark keeps a single personal copy and never uploads", async t => {
    const collection = {type: "FeatureCollection", name: "Watersheds", features: []};
    let copies = 0, uploads = 0;
    const {controller, local, events} = setup(async (path, method) => {
        if (method === "PUT") {
            uploads++;
            throw Object.assign(new Error("Stale"), {status: 409});
        }
        if (path !== "/" + ID) return {revision: 2, collection};
        return {...snapshot(), layers: [{layerId: ID, contributorId: "me", revision: 2, polygonCount: 0}]};
    });
    t.after(() => controller.destroy());
    local.push({id: "local", collection: {...collection, features: [{id: "mine"}]}});
    bind(controller);
    let savedCopy;
    controller.recoverLayer = async (id, collection, current, recovery) => {
        assert.equal(current(), true);
        if (recovery.matchesShared && savedCopy === recovery.id) return;
        savedCopy = recovery.id;
        copies++;
        local[0] = {id, collection};
    };
    const storage = controller.storage;
    controller.storage = {getItem: storage.getItem, setItem() { throw new Error("Quota exceeded"); }};
    await controller.refresh();
    controller.requestRecovery("local");
    await Promise.all([controller.recover("local"), controller.recover("local")]);
    assert.match(events.at(-1)[1], /saved.*device.*try again/);
    assert.equal(controller.bindings.get("local").conflict, true);
    controller.storage = storage;
    await controller.recover("local");
    await controller.refresh();
    assert.equal(copies, 1);
    assert.equal(uploads, 1);
    assert.equal(events.at(-1)[2].confirmed, true);
});

for (const reopen of ["remembered map", "joined layer", "join code"]) {
    test(`a failed bookmark keeps local edits private when reopening by ${reopen}`, async t => {
        const key = "eolab-shared-annotation-layers-v1";
        const reference = {id: ID, joinCode: "ABCDEFGH"};
        const own = {layerId: ID, contributorId: "me", revision: 3, polygonCount: 1};
        const collection = {type: "FeatureCollection", name: "Watersheds", features: [{
            type: "Feature", id: "server", properties: {name: "Ridge", note: "Shared note"},
            geometry: {type: "Polygon", coordinates: [[[0, 0], [2, 0], [1, 2], [0, 0]]]},
        }]};
        const writes = [], copies = [], colors = [];
        let savedCopy;
        const unrelated = {localId: "parks", sessionId: "22222222-2222-4222-8222-222222222222",
            contributorId: "rich", revision: 7, conflict: true, conflictId: "33333333-3333-4333-8333-333333333333"};
        const stored = new Map([[key, JSON.stringify([unrelated, {localId: "mine", sessionId: ID, contributorId: "me", revision: 2}])]]);
        const local = {id: "mine", collection: structuredClone(collection)};
        local.collection.features[0].properties.note = "First local note";
        /** Open a new tab with the last device save and the same contributor and bookmarks.
         * @param {{id:string,collection:Object}} saved Device-saved contribution.
         * @return {ReturnType<typeof setup>} New controller, local snapshots and observed display events.
         */
        function openTab(saved) {
            const tab = setup(async (path, method, body) => {
                if (method === "PUT") {
                    writes.push(structuredClone(body));
                    if (body.revision !== own.revision) throw Object.assign(new Error("Stale"), {status: 409});
                    return {revision: ++own.revision};
                }
                if (method === "PATCH") { colors.push(body.color); return body; }
                if (path.includes("/contributors/")) return {revision: own.revision, collection: structuredClone(collection)};
                return {...snapshot(), layers: [{...own}]};
            });
            t.after(() => tab.controller.destroy());
            tab.local.push(structuredClone(saved));
            tab.controller.storage = {getItem: name => stored.get(name), setItem: (name, value) => stored.set(name, value)};
            tab.controller.recoverLayer = async (id, shared, current, recovery) => {
                assert.equal(current(), true);
                if (recovery.matchesShared && savedCopy === recovery.id) return;
                savedCopy = recovery.id;
                copies.push(tab.local[0].collection.features[0].properties.note);
                tab.local[0] = {id, collection: structuredClone(shared)};
                tab.local[0].collection.features[0].id = "device";
            };
            return tab;
        }
        const first = openTab(local);
        await first.controller.start({restoreBindings: false, refreshImmediately: false});
        await first.controller.openMapReference(reference);
        assert.equal(first.events.at(-1)[2].canRecover, true);
        const save = first.controller.storage.setItem;
        first.controller.storage.setItem = () => { throw new Error("Quota exceeded"); };
        first.controller.requestRecovery("mine");
        await first.controller.recover("mine");
        assert.match(first.events.at(-1)[1], /saved.*device.*try again/);
        assert.deepEqual(copies, ["First local note"]);
        first.controller.storage.setItem = save;
        const edited = reopen !== "join code";
        if (edited) {
            // Cancel leaves the device drawing editable while sharing is paused.
            first.local[0] = structuredClone(first.local[0]);
            first.local[0].collection.features[0].properties.note = "Private after Cancel";
            await first.controller.setContributorColor("mine", "#123456");
            assert.deepEqual(colors, ["#123456"]);
            assert.equal(first.events.at(-1)[2].canRecover, true);
        }
        first.controller.destroy();
        const next = openTab(first.local[0]);
        await next.controller.start({restoreBindings: false, refreshImmediately: false});
        if (reopen === "remembered map") await next.controller.openMapReference(reference);
        if (reopen === "joined layer") await next.controller.addJoinedLayer(reference);
        if (reopen === "join code") await next.controller.connect("join", reference.joinCode, "Rich");
        await next.controller.refresh();
        assert.deepEqual(writes.map(write => [write.revision, write.collection.features[0].properties.note]),
            [[2, "First local note"]], "only the original rejected edit reached the server");
        assert.equal(next.events.at(-1)[2].canRecover, true);
        assert.equal(JSON.parse(stored.get(key))[1].revision, 2);
        assert.equal(next.local[0].collection.features[0].properties.note, edited ? "Private after Cancel" : "Shared note");
        next.controller.requestRecovery("mine");
        await next.controller.recover("mine");
        await next.controller.refresh();
        assert.deepEqual(copies, edited ? ["First local note", "Private after Cancel"] : ["First local note"]);
        assert.equal(next.local[0].collection.features[0].properties.note, "Shared note");
        assert.equal(next.events.at(-1)[2].confirmed, true);
        assert.equal(writes.length, 1);
        const [stillPaused, resumed] = JSON.parse(stored.get(key));
        assert.deepEqual(stillPaused, unrelated);
        assert.equal(resumed.revision, 3);
        next.controller.destroy();
        const resumedTab = openTab(next.local[0]);
        await resumedTab.controller.start({restoreBindings: false, refreshImmediately: false});
        await resumedTab.controller.openMapReference(reference);
        resumedTab.local[0].collection.features[0].properties.note = "Deliberate shared edit";
        await resumedTab.controller.refresh();
        assert.deepEqual(writes.map(write => [write.revision, write.collection.features[0].properties.note]),
            [[2, "First local note"], [3, "Deliberate shared edit"]]);
    });
}

test("a color save in an older tab cannot erase another tab's sharing pause", async t => {
    const {controller, local, stored} = setup(async (_path, method, body) => {
        if (method === "PATCH") return body;
        if (method === "PUT") return {revision: 3};
        return snapshot();
    });
    t.after(() => controller.destroy());
    const key = "eolab-shared-annotation-layers-v1";
    await controller.connect("join", "ABCDEFGH", "Rich");
    const [bookmark] = JSON.parse(stored.get(key));
    local[0].deviceRevision = 1;
    const paused = {...bookmark, conflict: true, conflictId: "33333333-3333-4333-8333-333333333333", revision: 2};
    stored.set(key, JSON.stringify([paused]));
    await controller.setContributorColor(local[0].id, "#123456");
    assert.deepEqual(JSON.parse(stored.get(key)), [paused]);
    const resumed = {...bookmark, conflict: false, recoveryDeviceRevision: 2};
    stored.set(key, JSON.stringify([resumed]));
    await controller.setContributorColor(local[0].id, "#654321");
    assert.deepEqual(JSON.parse(stored.get(key)), [resumed]);
});

test("a color save preserves another tab's newer bookmark without using its revision for uploads", async t => {
    const revisions = [];
    const {controller, local, stored} = setup(async (_path, method, body) => {
        if (method === "PATCH") return body;
        if (method === "PUT") {
            revisions.push(body.revision);
            if (body.revision === 0) return {revision: 3};
            throw Object.assign(new Error("Stale"), {status: 409});
        }
        return snapshot();
    });
    t.after(() => controller.destroy());
    const key = "eolab-shared-annotation-layers-v1";
    await controller.connect("join", "ABCDEFGH", "Rich");
    const [bookmark] = JSON.parse(stored.get(key));
    local[0].deviceRevision = 1;
    const newer = {...bookmark, revision: 5, conflict: false, recoveryDeviceRevision: 2};
    stored.set(key, JSON.stringify([newer]));
    await controller.setContributorColor(local[0].id, "#123456");
    local[0].collection.features.push({properties: {note: "Older tab"}});
    await controller.refresh();
    assert.deepEqual(revisions, [0, 3]);
    assert.deepEqual(JSON.parse(stored.get(key)), [newer]);
});

test("a new conflict at the last recovery's device revision survives an unrelated layer save", async t => {
    const other = "22222222-2222-4222-8222-222222222222";
    const {controller, local, stored} = setup(async (path, method) => {
        const id = path.startsWith(`/${ID}`) ? ID : other;
        if (method !== "PUT") return {...snapshot(), id};
        if (id === ID) throw Object.assign(new Error("Stale"), {status: 409});
        return {revision: 2};
    });
    t.after(() => controller.destroy());
    const key = "eolab-shared-annotation-layers-v1";
    const recovered = {localId: "first", sessionId: ID, contributorId: "me", revision: 3, recoveryDeviceRevision: 9};
    const unrelated = {localId: "second", sessionId: other, contributorId: "me", revision: 1};
    local.push({id: "first", collection: {features: []}, deviceRevision: 9},
        {id: "second", collection: {features: []}, deviceRevision: 9});
    stored.set(key, JSON.stringify([recovered, unrelated]));
    await controller.start({refreshImmediately: false});
    stored.set(key, JSON.stringify([{...recovered, revision: 4}, unrelated]));
    await controller.refresh();
    const [paused, saved] = JSON.parse(stored.get(key));
    assert.equal(paused.conflict, true);
    assert.equal(paused.recoveryDeviceRevision, 9);
    assert.equal(saved.revision, 2);
});

test("recovery waits for a blocked sharing pause to be recorded before replacing the drawing", async t => {
    const {controller, local, stored, events} = setup(async (path, method) => {
        if (method === "PUT") throw Object.assign(new Error("Stale"), {status: 409});
        if (path.includes("/contributors/")) return {revision: 3, collection: {features: []}};
        return {...snapshot(), layers: [{layerId: ID, contributorId: "me", revision: 3, polygonCount: 0}]};
    });
    t.after(() => controller.destroy());
    const key = "eolab-shared-annotation-layers-v1";
    local.push({id: "mine", collection: {features: [{id: "private"}]}});
    stored.set(key, JSON.stringify([{localId: "mine", sessionId: ID, contributorId: "me", revision: 2}]));
    const save = controller.storage.setItem;
    controller.storage.setItem = () => { throw new Error("Storage blocked"); };
    let replacements = 0;
    controller.recoverLayer = async (id, collection) => { replacements++; local[0] = {id, collection}; };
    await controller.start();
    controller.requestRecovery("mine");
    await controller.recover("mine");
    assert.equal(replacements, 0);
    assert.match(events.at(-1)[1], /Storage blocked/);
    controller.storage.setItem = save;
    await controller.recover("mine");
    assert.equal(replacements, 1);
    assert.equal(JSON.parse(stored.get(key))[0].revision, 3);
});

test("a conflict on a color request never offers to replace polygons", async t => {
    const {controller, local, events} = setup(async (_path, method) => {
        if (method === "PATCH") throw Object.assign(new Error("Profile changed"), {status: 409});
        return snapshot();
    });
    t.after(() => controller.destroy());
    local.push({id: "local", collection: {features: []}});
    bind(controller);
    await controller.setContributorColor("local", "#ff0022");
    assert.equal(events.at(-1)[2].canRecover, false);
    assert.equal(events.at(-1)[2].status, "Profile changed");
});

test("a removed map layer stops writes and polling without deleting its shared contents", async () => {
    const calls = [];
    const { controller, local } = setup(async (path, method) => { calls.push([path, method]); return method === "PUT" ? { revision: 1 } : snapshot(); });
    local.push({ id: "local", collection: { features: [] } }); bind(controller);
    try {
        await controller.refresh(); calls.length = 0; local.length = 0;
        await controller.refresh(); assert.deepEqual(calls, []);
    } finally { controller.destroy(); }
});

test("in-flight refresh cannot publish or upload a layer removed while waiting", async () => {
    let release; const writes = [];
    const { controller, local, events } = setup(async (_path, method) => {
        if (method === "PUT") { writes.push(method); return { revision: 1 }; }
        return new Promise(resolve => { release = resolve; });
    });
    local.push({ id: "local", collection: { features: [] } }); bind(controller);
    try {
        const pending = controller.refresh(); local.length = 0; release(snapshot()); await pending;
        assert.deepEqual(writes, []); assert.deepEqual(events, []);
    } finally { controller.destroy(); }
});

test("saved contributor identity cannot silently become a different contributor", async () => {
    const writes = []; const changed = { ...snapshot(), contributorId: "other" };
    const { controller, local, events } = setup(async (_path, method) => { if (method === "PUT") writes.push(method); return changed; });
    local.push({ id: "local", collection: { features: [] } }); bind(controller);
    try {
        await controller.refresh(); assert.deepEqual(writes, []);
        assert.match(events.at(-1)[2].status, /different contributor/);
        await controller.connect("join", "ABCDEFGH", "Maria"); assert.equal(local.length, 1);
        assert.match(events.at(-1)[1], /different contributor/);
    } finally { controller.destroy(); }
});

test("same-origin API retains private cookie handling and actionable validation errors", async () => {
    const api = new AnnotationSessionsApi(async (url, options) => {
        assert.equal(url, "/api/annotation-sessions/join");
        assert.equal(options.credentials, "same-origin"); assert.equal(options.headers["X-EOLab-Annotations"], "1");
        return { ok: false, status: 409, json: async () => ({ detail: "That name is already used" }) };
    });
    await assert.rejects(api.request("/join", "POST", {}), error => error.status === 409 && /already used/.test(error.message));
});

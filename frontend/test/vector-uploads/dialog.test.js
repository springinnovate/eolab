import test from "node:test";
import assert from "node:assert/strict";
import { UploadsDialog } from "../../src/uploads/dialog.js";
import { deleteUpload, deleteUploadedFile, getUpload, getRasterUpload, getUploadStorageSummary, listUploads, uploadPolygons, uploadFile } from "../../src/uploads/api.js";

/** Minimal dialog elements that expose user actions and the component's rendered state. */
class Element extends EventTarget {
    /** @param {Object} document Document tracking focus. @param {string} tag Element tag. */
    constructor(document, tag) {
        super();
        Object.assign(this, { document, tagName: tag, children: [], value: "", files: [], textContent: "", hidden: false, disabled: false, open: false });
        this.attributes = new Map();
        this.classes = new Set();
        this.classList = { toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name) };
    }
    /** @param {...Element} children Child elements. @return {void} */
    append(...children) { this.children.push(...children); }
    /** @param {Element} node Possible descendant. @return {boolean} Whether this element contains it. */
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    /** @param {...Element} children Replacement children. @return {void} */
    replaceChildren(...children) { this.children = children; }
    /** @param {string} name Attribute name. @param {string} value Attribute value. @return {void} */
    setAttribute(name, value) { this.attributes.set(name, value); }
    /** Open the dialog. @return {void} */
    showModal() { this.open = true; }
    /** Close the dialog and emit its browser event. @return {void} */
    close() { this.open = false; this.dispatchEvent(new Event("close")); }
    /** Record focus. @return {void} */
    focus() { this.document.activeElement = this; }
}

/**
 * Create a closed dialog with controllable upload and map operations.
 * @param {Object} [options] Upload listing, deletion and map callbacks.
 * @return {{dialog:UploadsDialog,document:Object}} Dialog and focus-tracking document.
 */
function createDialog(options = {}) {
    const document = { createElement: tag => new Element(document, tag) };
    document.body = document.createElement("body");
    const library = document.createElement("section"), search = document.createElement("input"), trigger = document.createElement("button");
    library.append(search, trigger);
    document.body.append(library);
    const elements = new Map([["#upload-polygons", trigger], ["#find-upload", search], ["#source-uploads", library]]);
    document.querySelector = selector => elements.get(selector) ?? null;
    const list = options.list ?? (async () => []);
    const dialog = new UploadsDialog({ document, appTitle: "EOLab", addToMap: async () => {},
        isOnMap: () => false, revealOnMap() {}, removeFromMap() {}, onDeleted() {}, ...options,
        list: async () => storageSummary(await list()) });
    return { dialog, document };
}

/** Supply the complete server allowance around controlled stored-file fixtures.
 * @param {Object[]} uploads Available uploads.
 * @param {Object} [changes] Server counts or limits to override.
 * @return {Object} Shared upload summary.
 */
function storageSummary(uploads, changes = {}) {
    for (const upload of uploads) {
        upload.kind ??= "vector";
        upload.size_bytes ??= 1024;
        upload.created_at ??= "2026-11-15T00:00:00Z";
        upload.expires_at ??= "2026-11-22T00:00:00Z";
    }
    return {uploads, used_files: uploads.length, max_files: 5, used_bytes: uploads.length * 1024,
        max_bytes: 500 * 1024 * 1024, max_file_bytes: 100 * 1024 * 1024, retained_files: 0, ...changes};
}

/**
 * Build a dialog connected to real upload transport with controlled HTTP and map completion.
 * @param {typeof fetch} fetcher Upload response provider.
 * @param {(upload:import('../../src/uploads/api.js').VectorUpload)=>Promise<void>} addToMap Map composition callback.
 * @param {Object} [options] Upload listing, deletion and map callbacks.
 * @param {string} [filename="Café wetlands.gpkg"] User-selected polygon filename.
 * @return {Promise<{dialog:UploadsDialog,document:Object,file:File}>} Selected upload form.
 */
async function setup(fetcher, addToMap, options = {}, filename = "Café wetlands.gpkg") {
    const { dialog, document } = createDialog({ addToMap,
        upload: (file, name) => uploadFile(file, name, fetcher), ...options });
    await dialog.loadUploads();
    await dialog.open();
    const file = new File(["original polygon file bytes"], filename);
    dialog.file.files = [file];
    dialog.file.dispatchEvent(new Event("change"));
    return { dialog, document, file };
}

test("raster upload, reopening and deletion use the raster endpoint with the browser's ownership cookie", async () => {
    const upload = {id: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", kind: "raster", name: "Reference mask"};
    const file = new File(["TIFF bytes"], "mask.TIFF", {type: "image/tiff"}), requests = [];
    const fetcher = async (url, options) => {
        requests.push({url, options});
        return options.method === "DELETE" ? new Response(null, {status: 204}) : new Response(JSON.stringify(upload));
    };
    assert.deepEqual(await uploadFile(file, upload.name, fetcher), upload);
    assert.equal(requests[0].url, "/api/raster-uploads?name=Reference+mask");
    assert.equal(requests[0].options.body, file);
    assert.equal(requests[0].options.headers["Content-Type"], "image/tiff");
    assert.equal(requests[0].options.headers["X-EOLab-Uploads"], "1");
    assert.deepEqual(await getRasterUpload(upload.id, fetcher), upload);
    await deleteUploadedFile(upload, fetcher);
    assert.equal(requests[2].options.method, "DELETE");
    assert.equal(requests[2].options.headers["X-EOLab-Uploads"], "1");
    for (const request of requests.slice(1)) assert.equal(request.url, `/api/raster-uploads/${upload.id}`);
    for (const request of requests) {
        assert.equal(request.options.credentials, "same-origin"); assert.equal(request.options.cache, "no-store");
    }
    await assert.rejects(uploadFile(new File(["x"], "unknown.zip"), "Unknown", fetcher), /Choose a polygon GeoPackage/);
    assert.equal(requests.length, 3);
});

for (const extension of ["gpkg", "geojson", "JSON"]) test(`upload form sends ${extension} and the chosen name, then adds the returned record to the map`, async () => {
    const admitted = { id: "opaque-upload", name: "Floodplain & wetlands", fields: { label: "str" }, geometry_type: "Polygon" };
    let finishUpload;
    let finishMap;
    let request;
    let mapped;
    const { dialog, document, file } = await setup(async (url, options) => {
        request = { url, options };
        return new Promise(resolve => { finishUpload = () => resolve(new Response(JSON.stringify(admitted), { status: 201 })); });
    }, async upload => {
        mapped = upload;
        return new Promise(resolve => { finishMap = resolve; });
    }, {}, `Café wetlands.${extension}`);
    assert.equal(dialog.name.value, "Café wetlands");
    assert.match(dialog.file.accept, /\.geojson/);
    assert.match(dialog.file.accept, /\.json/);
    assert.match(dialog.fileHelp.textContent, /GeoJSON/);
    assert.ok(document.activeElement === dialog.file);
    dialog.name.value = " Floodplain & wetlands ";
    const usage = Promise.withResolvers();
    dialog.list = () => usage.promise;
    const pending = dialog.uploadAndAdd();
    assert.equal(request.url, "/api/vector-uploads?name=Floodplain+%26+wetlands");
    assert.equal(request.options.body, file);
    assert.equal(request.options.credentials, "same-origin");
    assert.equal(request.options.cache, "no-store");
    assert.deepEqual(request.options.headers, { "Content-Type": extension === "gpkg" ? "application/geopackage+sqlite3" : "application/geo+json", "X-EOLab-Uploads": "1" });
    assert.equal(dialog.status.textContent, "Uploading file…");
    assert.equal(dialog.progress.hidden, false);
    assert.equal(dialog.cancel.disabled, true);
    assert.equal(dialog.dialog.dispatchEvent(new Event("cancel", { cancelable: true })), false);
    finishUpload();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(mapped, admitted);
    assert.equal(dialog.status.textContent, "Adding layer to map…");
    assert.equal(dialog.dialog.open, true);
    finishMap();
    await pending;
    assert.equal(dialog.dialog.open, false);
    assert.equal(document.activeElement, dialog.trigger);
    assert.equal(dialog.progress.hidden, true);
    usage.resolve(storageSummary([admitted]));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dialog.trigger.textContent, "Upload a file");
});

test("a map offers only its enabled file types for new uploads and stored files", async () => {
    const polygons = {id: "a", name: "Wetlands", kind: "vector"};
    const mask = {id: "b", name: "Wetland mask", kind: "raster"};
    for (const [allowed, filename] of [[polygons, "mask.TIFF"], [mask, "areas.geojson"]]) {
        const requests = [], mapped = [];
        const {dialog} = await setup(async url => {
            requests.push(url);
            return Response.json(allowed);
        }, async upload => mapped.push(upload), {
            availability: {polygonUploads: allowed === polygons, rasterUploads: allowed === mask, mapContents: false},
            list: async () => [polygons, mask], isOnMap: () => true,
        }, filename);
        assert.deepEqual(dialog.rows.map(row => row.upload.id), [allowed.id]);
        assert.equal(dialog.rows[0].reveal.hidden, true);
        assert.equal(dialog.file.accept, allowed === polygons ? ".gpkg,.geojson,.json" : ".tif,.tiff");
        assert.doesNotMatch(dialog.fileHelp.textContent, allowed === polygons ? /GeoTIFF/ : /GeoJSON/);
        assert.match(dialog.usage.textContent, /2 of 5 files used/);
        await dialog.uploadAndAdd();
        assert.deepEqual(requests, []);
        assert.deepEqual(mapped, []);
        assert.equal(dialog.dialog.open, true);
        assert.match(dialog.status.textContent, /choose/i);
        dialog.file.files = [new File(["file"], allowed === polygons ? "area.GeoJSON" : "mask.TIF")];
        dialog.file.dispatchEvent(new Event("change"));
        await dialog.uploadAndAdd();
        assert.equal(requests.length, 1);
        assert.deepEqual(mapped, [allowed]);
        assert.equal(dialog.dialog.open, false);
        dialog.setAvailability({polygonUploads: false, rasterUploads: false, mapContents: true});
        assert.equal(dialog.trigger.disabled, true);
        await dialog.open();
        assert.equal(dialog.dialog.open, false);
        assert.equal(dialog.rows.length, 0);
    }
});

test("full storage explains hidden files, retained inputs and pending uploads without offering impossible deletion", async () => {
    const masks = Array.from({length: 5}, (_, i) => ({id: String(i), name: "Mask " + i, kind: "raster"}));
    const {dialog} = createDialog({availability: {polygonUploads: true, rasterUploads: false, mapContents: true}});
    dialog.list = async () => storageSummary(masks);
    await dialog.open();
    assert.equal(dialog.rows.length, 0);
    assert.match(dialog.empty.textContent, /raster masks/i);
    assert.match(dialog.quotaHelp.textContent, /Your uploads.*own map/);
    for (const retained_files of [0, 5]) {
        dialog.list = async () => storageSummary([], {used_files: 5, retained_files});
        await dialog.loadUploads();
        assert.doesNotMatch(dialog.quotaHelp.textContent, /delete an uploaded file/i);
        assert.match(dialog.quotaHelp.textContent, retained_files ? /calculations finish/ : /upload.*finish/);
    }
});

test("an admission failure keeps the file and name editable and displays the server explanation", async () => {
    let mapCalls = 0;
    const { dialog, file } = await setup(async () => new Response(JSON.stringify({ detail: "Upload a GeoPackage with exactly one layer." }), { status: 422 }),
        async () => { mapCalls++; });
    dialog.name.value = "My polygons";
    const usage = Promise.withResolvers();
    dialog.list = () => usage.promise;
    const uploading = dialog.uploadAndAdd();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dialog.status.textContent, "Upload a GeoPackage with exactly one layer.");
    assert.equal(dialog.cancel.disabled, false);
    assert.equal(dialog.submit.disabled, true);
    usage.resolve(storageSummary([]));
    await uploading;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mapCalls, 0);
    assert.equal(dialog.file.files[0], file);
    assert.equal(dialog.name.value, "My polygons");
    assert.equal(dialog.file.disabled, false);
    assert.equal(dialog.name.disabled, false);
    assert.equal(dialog.dialog.open, true);
    assert.equal(dialog.status.textContent, "Upload a GeoPackage with exactly one layer.");
    assert.equal(dialog.status.classes.has("is-error"), true);
    assert.equal(dialog.submit.textContent, "Upload and add to map");
    dialog.cancel.dispatchEvent(new Event("click"));
    assert.equal(dialog.dialog.open, false);
});

test("a rendering failure retries the admitted upload without sending its bytes again", async () => {
    let uploads = 0;
    const mapped = [];
    const { dialog } = await setup(async () => {
        uploads++;
        return new Response(JSON.stringify({ id: "existing-upload", name: "Wetlands" }), { status: 201 });
    }, async upload => {
        mapped.push(upload);
        if (mapped.length === 1) throw new Error("Rendering is unavailable. Try again.");
    });
    await dialog.uploadAndAdd();
    assert.equal(dialog.file.disabled, true);
    assert.equal(dialog.name.disabled, true);
    assert.equal(dialog.cancel.disabled, false);
    assert.equal(dialog.cancel.textContent, "Close");
    assert.equal(dialog.submit.textContent, "Retry adding to map");
    assert.match(dialog.status.textContent, /File uploaded. Couldn’t add it to the map.*Rendering is unavailable/);
    await dialog.uploadAndAdd();
    assert.equal(uploads, 1);
    assert.equal(mapped[0], mapped[1]);
    assert.equal(dialog.dialog.open, false);
    await dialog.open();
    assert.equal(dialog.uploaded, null);
    assert.equal(dialog.name.disabled, false);
    assert.equal(dialog.name.value, "");
});

test("upload transport explains network and non-JSON server failures", async () => {
    const file = new File(["bytes"], "polygons.gpkg");
    await assert.rejects(uploadPolygons(file, "Polygons", async () => { throw new TypeError("Failed to fetch"); }),
        /Could not reach the server/);
    await assert.rejects(uploadPolygons(file, "Polygons", async () => new Response("proxy size limit", { status: 413 })),
        /Choose a smaller file or ask the administrator/);
});

test("stored uploads are searchable inline and only Show in Map layers reveals their retained view", async () => {
    const uploads = [{id: "mask-a", name: "Wetlands east", kind: "raster"}, {id: "poly-b", name: "Wetlands west"}, {id: "c", name: "Floods"}];
    const mapped = new Set(["mask-a"]), reveals = [];
    let lists = 0;
    const {dialog, document} = createDialog({
        addToMap: async upload => mapped.add(upload.id), isOnMap: id => mapped.has(id), revealOnMap: id => reveals.push(id),
        upload: () => assert.fail("An existing file must not be uploaded again"),
        list: () => listUploads(async (url, options) => {
            lists++;
            assert.equal(url, "/api/vector-uploads");
            assert.equal(options.credentials, "same-origin");
            assert.equal(options.cache, "no-store");
            return new Response(JSON.stringify(uploads));
        }),
    });
    await dialog.loadUploads();
    assert.equal(dialog.dialog.open, false);
    assert.ok(dialog.library.contains(dialog.usage) && dialog.library.contains(dialog.uploadList) && dialog.library.contains(dialog.confirmation));
    assert.ok(dialog.dialog.contains(dialog.file) && !dialog.dialog.contains(dialog.uploadList));
    dialog.search.value = "  tLANds  ";
    dialog.search.dispatchEvent(new Event("input"));
    assert.deepEqual(dialog.rows.map(entry => entry.row.hidden), [false, false, true]);
    const [east, west] = dialog.rows;
    assert.equal(east.included.hidden, false);
    assert.equal(east.reveal.hidden, false);
    assert.equal(west.reveal.hidden, true);
    assert.equal(west.add.attributes.get("aria-label"), "Add to map: Wetlands west");
    west.add.focus();
    west.add.dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dialog.dialog.open, false);
    assert.ok(document.activeElement === west.add);
    assert.deepEqual(reveals, []);
    assert.equal(west.included.hidden, false);
    assert.equal(west.reveal.hidden, false);
    assert.equal(west.add.textContent, "Remove from map");
    west.reveal.dispatchEvent(new Event("click"));
    east.reveal.dispatchEvent(new Event("click"));
    assert.deepEqual(reveals, ["poly-b", "mask-a"]);
    assert.equal(dialog.search.value, "  tLANds  ");
    dialog.search.value = "Thaw";
    dialog.search.dispatchEvent(new Event("input"));
    assert.equal(dialog.empty.hidden, false);
    assert.equal(dialog.empty.textContent, "No matching uploads.");
    assert.equal(lists, 1);
});

test("listing failures can be retried without changing map layers or the file form", async () => {
    let fail = true;
    const { dialog, file } = await setup(() => assert.fail("No upload"), () => assert.fail("No map change"), {
        list: async () => {
            if (fail) throw new Error("Upload storage could not be read. Try again shortly.");
            return [{ id: "stored-upload", name: "Wetlands" }];
        },
    });
    assert.equal(dialog.retry.hidden, false);
    assert.match(dialog.status.textContent, /Upload storage/);
    fail = false;
    await dialog.loadUploads();
    assert.equal(dialog.rows.length, 1);
    assert.equal(dialog.retry.hidden, true);
    assert.equal(dialog.file.files[0], file);
    assert.equal(dialog.status.textContent, "");
});

test("initial and retry list requests remain dismissible by Close and Escape", async t => {
    for (const retry of [false, true]) {
        for (const escape of [false, true]) {
            await t.test(`${retry ? "retry" : "initial"} via ${escape ? "Escape" : "Close"}`, async () => {
                let finishList;
                const { dialog, document } = createDialog({ list: async () => { throw new Error("Try loading again."); } });
                if (retry) await dialog.open();
                dialog.list = () => new Promise(resolve => { finishList = resolve; });
                const loading = retry ? dialog.loadUploads() : dialog.open();
                assert.equal(dialog.cancel.disabled, false);
                assert.equal(dialog.file.disabled, true);
                assert.equal(dialog.submit.disabled, true);
                assert.equal(dialog.progress.hidden, false);
                assert.equal(dialog.dialog.attributes.get("aria-busy"), "true");
                if (escape) {
                    const event = new Event("cancel", { cancelable: true });
                    dialog.dialog.dispatchEvent(event);
                    assert.equal(event.defaultPrevented, false);
                    dialog.dialog.close(); // Native dialog cancellation closes after the event.
                } else dialog.cancel.dispatchEvent(new Event("click"));
                assert.equal(dialog.dialog.open, false);
                assert.equal(document.activeElement, dialog.trigger);
                finishList(storageSummary([{ id: "late-upload", name: "Late response" }]));
                await loading;
                assert.equal(dialog.rows[0].upload.id, "late-upload", "the source list stays live after the file form closes");
                assert.ok(document.activeElement === dialog.trigger);
            });
        }
    }
});

test("a cold file form keeps Close focused while a usable storage allowance is unknown", async t => {
    for (const fail of [false, true]) {
        await t.test(fail ? "failure" : "success", async () => {
            let finishList;
            const { dialog, document } = createDialog({ list: () => new Promise((resolve, reject) => {
                finishList = () => fail ? reject(new Error("Try again.")) : resolve([{ id: "stored", name: "Stored upload" }]);
            }) });
            const opening = dialog.open();
            assert.ok(document.activeElement === dialog.cancel, "Close is the enabled control while the allowance is unknown");
            finishList();
            await opening;
            assert.ok(document.activeElement === dialog.cancel, "Close is the enabled control while the allowance is unknown");
            assert.equal(dialog.cancel.disabled, false);
            assert.equal(dialog.file.disabled, fail);
        });
    }
});

test("obsolete list success and failure cannot change a reopened dialog or release its busy state", async t => {
    for (const fail of [false, true]) {
        await t.test(fail ? "failure" : "success", async () => {
            const requests = [];
            const { dialog, document } = createDialog({ list: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) });
            const firstOpening = dialog.open();
            dialog.cancel.dispatchEvent(new Event("click"));
            const secondOpening = dialog.open();
            assert.ok(document.activeElement === dialog.cancel, "Close is the enabled control while the allowance is unknown");
            if (fail) requests[0].reject(new Error("Obsolete failure"));
            else requests[0].resolve([{ id: "obsolete", name: "Obsolete upload" }]);
            await firstOpening;
            assert.equal(dialog.status.textContent, "Loading your uploads…");
            assert.equal(dialog.retry.hidden, true);
            assert.equal(dialog.rows.length, 0);
            assert.equal(dialog.file.disabled, true);
            assert.equal(dialog.progress.hidden, false);
            assert.equal(dialog.dialog.attributes.get("aria-busy"), "true");
            assert.ok(document.activeElement === dialog.cancel, "Close is the enabled control while the allowance is unknown");
            requests[1].resolve([{ id: "current", name: "Current upload" }]);
            await secondOpening;
            assert.equal(dialog.rows[0].upload.id, "current");
            assert.equal(dialog.file.disabled, false);
            assert.equal(dialog.progress.hidden, true);
            assert.ok(document.activeElement === dialog.cancel, "Close is the enabled control while the allowance is unknown");
        });
    }
});

test("late close events and a superseded library read keep the current file admission pending", async () => {
    const requests = [];
    let finishMap;
    const {dialog, document} = createDialog({
        list: () => new Promise(resolve => requests.push(resolve)),
        upload: async () => ({id: "new", name: "New upload"}),
        addToMap: () => new Promise(resolve => { finishMap = resolve; }),
    });
    const stale = dialog.loadUploads();
    const opening = dialog.open();
    requests[1]([{id: "current", name: "Current upload"}]);
    await opening;
    dialog.file.files = [new File(["x"], "new.geojson")];
    dialog.name.value = "New upload";
    const adding = dialog.uploadAndAdd();
    await new Promise(resolve => setImmediate(resolve));
    dialog.dialog.dispatchEvent(new Event("close"));
    requests[0]([{id: "obsolete", name: "Obsolete upload"}]);
    await stale;
    assert.equal(dialog.rows[0].upload.id, "current");
    assert.equal(dialog.status.textContent, "Adding layer to map…");
    assert.equal(dialog.cancel.disabled, true);
    assert.equal(dialog.dialog.dispatchEvent(new Event("cancel", {cancelable: true})), false);
    assert.equal(dialog.progress.hidden, false);
    assert.ok(document.activeElement !== dialog.trigger);
    finishMap();
    await adding;
    assert.equal(dialog.dialog.open, false);
    assert.ok(document.activeElement === dialog.trigger);
    requests[2]([{id: "new", name: "New upload"}]);
});

test("a list response before the queued close event updates the inline source without taking focus", async t => {
    for (const fail of [false, true]) {
        await t.test(fail ? "failure" : "success", async () => {
            let complete;
            const { dialog, document } = createDialog({ list: () => new Promise((resolve, reject) => {
                complete = () => fail ? reject(new Error("Late failure")) : resolve([{ id: "late", name: "Late upload" }]);
            }) });
            const opening = dialog.open();
            dialog.dialog.open = false;
            dialog.trigger.focus();
            complete();
            await opening;
            assert.deepEqual(dialog.rows.map(row => row.upload.id), fail ? [] : ["late"]);
            assert.equal(dialog.retry.hidden, !fail);
            assert.equal(dialog.libraryStatus.textContent, fail ? "Late failure" : "");
            assert.ok(document.activeElement === dialog.trigger);
            dialog.dialog.dispatchEvent(new Event("close"));
        });
    }
});

test("repeated upload names identify the saved copy in each action and deletion prompt", async () => {
    const uploads = ["14:22:00", "14:22:00", "13:00:00"].map((time, i) => ({
        name: "Wetlands", id: String(i), created_at: "2026-11-15T" + time + "Z",
    }));
    const {dialog} = createDialog({list: async () => uploads, isOnMap: () => true});
    await dialog.loadUploads();
    const labels = dialog.rows.map(({row}) => row.children[0].textContent);
    assert.equal(new Set(labels).size, 3);
    for (const [index, {add, reveal, remove, upload}] of dialog.rows.entries()) {
        const label = labels[index];
        assert.ok(label.includes(new Date(upload.created_at).toLocaleString()));
        for (const button of [add, reveal, remove]) assert.ok(button.attributes.get("aria-label").includes(label));
        remove.dispatchEvent(new Event("click"));
        assert.ok(dialog.confirmationText.textContent.includes(label));
        dialog.keep.dispatchEvent(new Event("click"));
        assert.equal(dialog.document.activeElement, remove);
    }
});

test("deleting a file requires confirmation and preserves the map until server success", async () => {
    const upload = { id: "stored-upload", name: "Wetlands" };
    const deleted = [];
    let attempts = 0;
    let finish;
    const { dialog, document } = await setup(() => assert.fail("No upload"), () => assert.fail("No map addition"), {
        list: async () => deleted.length ? [] : [upload], isOnMap: () => true, onDeleted: id => deleted.push(id),
        deleteFile: upload => deleteUpload(upload.id, async (url, options) => {
            attempts++;
            assert.equal(url, "/api/vector-uploads/stored-upload");
            assert.equal(options.method, "DELETE");
            assert.equal(options.credentials, "same-origin");
            assert.equal(options.cache, "no-store");
            assert.deepEqual(options.headers, { "X-EOLab-Uploads": "1" });
            if (attempts === 1) return new Response(JSON.stringify({ detail: "Try deleting this file again." }), { status: 503 });
            return new Promise(resolve => { finish = () => resolve(new Response(null, { status: 204 })); });
        }),
    });
    dialog.cancel.dispatchEvent(new Event("click"));
    assert.equal(dialog.dialog.open, false, "stored-file actions belong to the source page");
    dialog.rows[0].remove.dispatchEvent(new Event("click"));
    assert.equal(attempts, 0);
    assert.equal(dialog.confirmation.hidden, false);
    assert.match(dialog.confirmationText.textContent, /cannot be reopened from saved maps.*already submitted can finish.*cannot be undone/);
    assert.equal(document.activeElement, dialog.keep);
    dialog.keep.dispatchEvent(new Event("click"));
    assert.equal(dialog.confirmation.hidden, true);
    assert.equal(document.activeElement, dialog.rows[0].remove);
    dialog.rows[0].remove.dispatchEvent(new Event("click"));
    await dialog.deleteSelectedUpload();
    assert.deepEqual(deleted, []);
    assert.equal(dialog.rows.length, 1);
    assert.equal(dialog.confirmation.hidden, false);
    assert.equal(dialog.status.textContent, "Try deleting this file again.");
    const deleting = dialog.deleteSelectedUpload();
    assert.equal(dialog.confirmDelete.disabled, true);
    assert.equal(dialog.keep.disabled, true);
    assert.equal(dialog.cancel.disabled, true);
    assert.deepEqual(deleted, []);
    finish();
    await deleting;
    assert.deepEqual(deleted, [upload.id]);
    assert.equal(dialog.rows.length, 0);
    assert.equal(dialog.empty.hidden, false);
    assert.equal(dialog.confirmation.hidden, true);
    assert.ok(document.activeElement === dialog.trigger || document.activeElement === dialog.search, "deleting the last listed file leaves focus in the visible source");
    assert.equal(dialog.libraryStatus.textContent, "Wetlands was removed from Your uploads.");
});

test("deleting the last search match keeps hidden files off the keyboard path even if the usage refresh fails", async () => {
    const hidden = {id: "dry", name: "Dry forest"}, wet = {id: "wet", name: "Wet forest"};
    let deleted = false;
    const {dialog, document} = createDialog({
        list: async () => {
            if (deleted) throw new Error("Could not refresh file usage.");
            return [hidden, wet];
        },
        deleteFile: async () => { deleted = true; },
    });
    await dialog.loadUploads();
    dialog.search.value = "wet";
    dialog.search.dispatchEvent(new Event("input"));
    dialog.rows[1].remove.dispatchEvent(new Event("click"));
    await dialog.deleteSelectedUpload();
    assert.deepEqual(dialog.rows.map(({upload}) => upload.id), ["dry"], "a confirmed deletion remains authoritative");
    assert.equal(dialog.rows[0].row.hidden, true);
    assert.equal(dialog.empty.textContent, "No matching uploads.");
    assert.ok(document.activeElement === dialog.search);
    assert.match(dialog.usage.textContent, /unavailable/);
});

test("reopening saved upload identifiers uses the current browser's credentials and reports unavailable files", async () => {
    const upload = { id: "stored-upload", name: "Wetlands" };
    assert.deepEqual(await getUpload(upload.id, async (url, options) => {
        assert.equal(url, "/api/vector-uploads/stored-upload");
        assert.equal(options.method, "GET");
        assert.equal(options.credentials, "same-origin");
        assert.equal(options.cache, "no-store");
        assert.equal(options.body, undefined);
        return new Response(JSON.stringify(upload));
    }), upload);
    for (const request of [getUpload, deleteUpload]) {
        await assert.rejects(request(upload.id, async () => new Response(JSON.stringify({
            detail: "This upload is not available to this browser.",
        }), { status: 404 })), /deleted or belong to another browser.*browser that uploaded the file.*upload it again/);
    }
});

test("shared usage names the configured service and blocks new files at 100 slots", async () => {
    const uploads = Array.from({length: 99}, (_, index) => ({id: String(index), name: `File ${index}`}));
    const {dialog} = createDialog({appTitle: "Regional EOLab"});
    dialog.list = async () => storageSummary(uploads, {max_files: 100});
    await dialog.open();
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.equal(dialog.rows.length, 99);
    assert.equal(dialog.file.disabled, false);
    assert.equal(dialog.quotaHelp.hidden, true);

    dialog.list = async () => storageSummary(uploads, {max_files: 100, used_files: 100, retained_files: 1});
    await dialog.loadUploads();
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.match(dialog.usage.textContent, /100 of 100 files used/);
    assert.match(dialog.retention.textContent, /1 deleted or expired file is still used by calculations/);
    assert.equal(dialog.file.disabled, true);
    assert.equal(dialog.submit.disabled, true);
    assert.equal(dialog.quotaHelp.hidden, false);
    assert.match(dialog.quotaHelp.textContent, /reached the upload limit/);
    assert.equal(dialog.rows[0].remove.disabled, false);
    assert.equal(dialog.cancel.disabled, false);
    const notice = dialog.dialog.children.find(child => child.textContent.startsWith("Only this browser"));
    assert.equal(notice.textContent, "Only this browser can access your uploads. Regional EOLab processes and stores files on its servers for up to 7 days, or until you delete them. Files in use are kept until the calculation finishes.");
    assert.match(dialog.fileHelp.textContent, /100 MiB per file/);
});

test("a lower configured allowance keeps existing uploads available to delete", async () => {
    const uploads = [{id: "areas", name: "Areas"}, {id: "mask", name: "Mask", kind: "raster"}];
    const {dialog} = createDialog();
    dialog.list = async () => storageSummary(uploads, {max_files: 1, max_bytes: 200 * 1024 * 1024});
    await dialog.open();
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.match(dialog.usage.textContent, /of 200 MiB/);
    assert.equal(dialog.file.disabled, true);
    assert.equal(dialog.submit.disabled, true);
    assert.equal(dialog.quotaHelp.hidden, false);
    assert.deepEqual(dialog.rows.map(row => row.remove.disabled), [false, false]);
});

test("removing a map layer preserves its file slot and focuses its new Add action", async () => {
    let onMap = true;
    const upload = {id: "wetlands", name: "Wetlands"};
    const {dialog, document} = createDialog({list: async () => [upload], isOnMap: () => onMap,
        removeFromMap: id => {assert.equal(id, upload.id); onMap = false;}, deleteFile: () => assert.fail("Map removal must not delete a file")});
    await dialog.open();
    dialog.rows[0].add.dispatchEvent(new Event("click"));
    assert.equal(dialog.rows[0].add.textContent, "Add to map");
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.equal(document.activeElement, dialog.rows[0].add);
    assert.equal(dialog.libraryStatus.textContent, "");
});

test("a deleted active input keeps its slot until the server reports native work stopped", async () => {
    const upload = {id: "active", name: "Active reference sites"};
    const {dialog} = createDialog({deleteFile: async () => {}});
    let deleted = false, stopped = false;
    dialog.list = async () => storageSummary(deleted ? [] : [upload], {used_files: stopped ? 0 : 1, retained_files: deleted && !stopped ? 1 : 0});
    dialog.onDeleted = () => { deleted = true; };
    await dialog.open();
    dialog.rows[0].remove.dispatchEvent(new Event("click"));
    await dialog.deleteSelectedUpload();
    assert.equal(dialog.rows.length, 0);
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.equal(dialog.retention.hidden, false);
    stopped = true;
    await dialog.loadUploads();
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.equal(dialog.retention.hidden, true);
});

test("opening the upload form or revisiting the source cannot release an in-progress stored-file addition", async () => {
    const pending = Promise.withResolvers();
    const upload = {id: "mask", name: "Mask", kind: "raster"};
    const {dialog} = createDialog({list: async () => [upload], addToMap: () => pending.promise});
    await dialog.loadUploads();
    const adding = dialog.addExistingUpload(upload);
    assert.equal(dialog.rows[0].add.disabled, true);
    assert.equal(dialog.trigger.disabled, true, "the separate form cannot start a conflicting operation");
    await dialog.loadUploads();
    assert.equal(dialog.rows[0].remove.disabled, true);
    assert.equal(dialog.rows[0].add.disabled, true);
    pending.resolve();
    await adding;
    assert.equal(dialog.libraryStatus.textContent, "");
    assert.equal(dialog.trigger.disabled, false);
    assert.equal(dialog.rows[0].add.disabled, false);
});

test("an older toolbar request cannot overwrite a newly opened upload manager", async () => {
    const {dialog} = createDialog();
    let finishOld;
    dialog.list = () => new Promise(resolve => { finishOld = resolve; });
    const old = dialog.refreshUsage();
    dialog.list = async () => storageSummary([{id: "current", name: "Current"}]);
    await dialog.open();
    finishOld(storageSummary([], {used_files: 5, retained_files: 5}));
    assert.equal(await old, false);
    assert.equal(dialog.trigger.textContent, "Upload a file");
    assert.equal(dialog.file.disabled, false);
});

test("shared summary transport retains browser ownership and does not cache usage", async () => {
    const summary = storageSummary([{id: "original", name: "Original"}]);
    assert.deepEqual(await getUploadStorageSummary(async (url, options) => {
        assert.equal(url, "/api/uploads");
        assert.equal(options.credentials, "same-origin");
        assert.equal(options.cache, "no-store");
        assert.equal(options.method, "GET");
        return new Response(JSON.stringify(summary));
    }), summary);
});

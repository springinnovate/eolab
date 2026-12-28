import test from "node:test";
import assert from "node:assert/strict";
import { AnnotationSessionsView } from "../../src/annotation-sessions/view.js";
import { AnnotationSessionsController } from "../../src/annotation-sessions/controller.js";

/** DOM test element supporting retained forms and movable status messages. */
class Element extends EventTarget {
    /** @param {Object} document Owner tracking focus. @param {string} tag HTML tag. */
    constructor(document, tag) {
        super(); this.ownerDocument = document; this.tagName = tag; this.children = [];
        this.attributes = new Map(); this.classes = new Set(); this.textContent = "";
        this.hidden = false; this.disabled = false; this.value = ""; this.open = false;
        this.classList = { toggle: (name, force) => force ? this.classes.add(name) : this.classes.delete(name) };
    }
    /** @param {...Element} nodes Elements to move into this parent. @return {void} */
    append(...nodes) { for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); } }
    /** Remove this element from its current parent. @return {void} */
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this); this.parentElement = null; }
    /** @param {...Element} nodes New child elements. @return {void} */
    replaceChildren(...nodes) { for (const child of [...this.children]) child.remove(); this.append(...nodes); }
    /** @return {Element|undefined} First child. */
    get firstChild() { return this.children[0]; }
    /** @param {string} name Attribute name. @param {string} value Attribute value. @return {void} */
    setAttribute(name, value) { this.attributes.set(name, value); }
    /** Show the modal. @return {void} */
    showModal() { this.open = true; }
    /** Close now and queue the native close event for a later task. @return {void} */
    close() { this.open = false; this.ownerDocument.closeEvents.push(() => this.dispatchEvent(new Event("close"))); }
    /** Apply the native Escape dismissal unless its cancel event is prevented. @return {void} */
    requestClose() {
        const event = new Event("cancel", { cancelable: true });
        this.oncancel?.(event); this.dispatchEvent(event);
        if (!event.defaultPrevented) this.close();
    }
    /** Focus this element. @return {void} */
    focus() { this.ownerDocument.activeElement = this; }
}

/** @return {Object} Minimal browser document with explicitly queued native close events. */
function createDocument() {
    const document = { createElement: tag => new Element(document, tag), closeEvents: [] };
    document.body = document.createElement("body");
    const buttons = new Map();
    document.querySelector = key => { if (!buttons.has(key)) buttons.set(key, document.createElement("button")); return buttons.get(key); };
    return document;
}

/** @return {Object} Dialog and connection calls through its public actions. */
function setup() {
    const document = createDocument();
    const calls = [];
    const view = new AnnotationSessionsView(document, { connect: (...args) => calls.push(args), rename: (...args) => calls.push(["rename", ...args]),
        recover: id => calls.push(["recover", id]), remove: id => calls.push(["remove", id]),
        reveal: id => calls.push(["reveal", id]), addLayer: layer => calls.push(["add", layer]) });
    return { view, document, calls };
}

/** Connect the real controller and view to held API requests and observable map callbacks.
 * @return {{controller:AnnotationSessionsController,view:AnnotationSessionsView,document:Object,requests:Object[],added:string[]}} Dialog boundary fixture.
 */
function setupController() {
    const document = createDocument(); const requests = []; const added = []; const stored = new Map();
    const controller = new AnnotationSessionsController({ document,
        api: { request: (path, method = "GET", body) => new Promise((resolve, reject) => requests.push({ path, method, body, resolve, reject })) },
        getLayers: () => [], saveLocalLayers: async () => {}, isLayerOnMap: id => added.includes(id),
        createLayer: async () => { added.push("local"); return "local"; }, present: () => {}, revealLayer: () => {},
        storage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
    });
    return { controller, view: controller.view, document, requests, added };
}

const MEMBERSHIP = { id: "11111111-1111-4111-8111-111111111111", name: "Watersheds", joinCode: "ABCDEFGH" };

/** Finish one held membership read with either layer metadata or a transport failure.
 * @param {{resolve:(value:Object[])=>void,reject:(error:Error)=>void}} request Held API request.
 * @param {"success"|"failure"} outcome Result to deliver.
 * @return {void}
 */
function finishList(request, outcome) {
    if (outcome === "success") request.resolve([MEMBERSHIP]);
    else request.reject(new Error("Old list unavailable"));
}

for (const outcome of ["success", "failure"]) {
    for (const oldFinishesFirst of [true, false]) {
        test(`reloading the source ignores old ${outcome} ${oldFinishesFirst ? "before" : "after"} the current list finishes`, async t => {
            const { controller, view, requests } = setupController(); t.after(() => controller.destroy());
            const old = controller.showYourLayers();
            const current = controller.showYourLayers();
            assert.equal(view.dialog.open, false);
            if (oldFinishesFirst) {
                finishList(requests[0], outcome); await old;
                assert.equal(view.libraryStatus.textContent, "Loading your layers…");
                assert.equal(view.library.children.length, 0);
            }
            requests[1].resolve([{ ...MEMBERSHIP, name: "Current list" }]); await current;
            if (!oldFinishesFirst) { finishList(requests[0], outcome); await old; }
            assert.equal(view.library.children[0].children[0].textContent, "Current list");
            assert.equal(view.libraryStatus.textContent, "");
            assert.equal(view.layerButtons[0].add.disabled, false);
            assert.equal(view.cancel.disabled, false);
            assert.equal(view.dialog.open, false);
        });
    }
}

for (const mode of ["create", "join", "contribute", "rename"]) {
    for (const outcome of ["success", "failure"]) {
        test(`opening ${mode} ignores the old membership read's ${outcome}`, async t => {
            const { controller, view, document, requests } = setupController(); t.after(() => controller.destroy());
            const old = controller.showYourLayers();
            view.open(mode, "local", mode === "rename" ? "Rich" : "ABCDEFGH");
            view.name.input.value = "Entered name";
            const heading = view.heading.textContent;
            for (const deliverClose of document.closeEvents.splice(0)) deliverClose();
            finishList(requests[0], outcome); await old;
            assert.equal(view.dialog.open, true);
            assert.equal(view.heading.textContent, heading);
            assert.equal(view.status.textContent, "");
            assert.equal(view.name.input.value, "Entered name");
            assert.equal(view.library.children.length, outcome === "success" ? 1 : 0);
            assert.equal(view.cancel.disabled, false);
        });
    }
}

test("a membership list can recover inline after a failed request", async t => {
    const { controller, view, requests, added } = setupController(); t.after(() => controller.destroy());
    const retry = view.document.querySelector("#retry-joined-layers");
    const failed = controller.showYourLayers();
    assert.equal(retry.hidden, true);
    requests[0].reject(new Error("Offline")); await failed;
    assert.equal(retry.hidden, false);
    assert.equal(view.dialog.open, false);
    assert.match(view.libraryStatus.textContent, /Could not load shared layers\. Offline/);
    assert.equal(view.cancel.disabled, false);
    retry.dispatchEvent(new Event("click"));
    assert.equal(retry.hidden, true);
    requests[1].resolve([]); await new Promise(setImmediate);
    assert.equal(retry.hidden, true);
    assert.match(view.libraryStatus.textContent, /No shared layers joined/);
    assert.equal(view.library.children.length, 0);
    assert.deepEqual(added, []);
});

for (const outcome of ["success", "failure"]) {
    test(`destroying the controller ignores a held list's ${outcome}`, async () => {
        const { controller, view, requests } = setupController();
        const pending = controller.showYourLayers(); controller.destroy();
        finishList(requests[0], outcome); await pending;
        assert.equal(view.libraryStatus.textContent, "Loading your layers…");
        assert.equal(view.library.children.length, 0);
    });
}

for (const mutation of ["create", "join", "rename", "add"]) {
    for (const outcome of ["success", "failure"]) {
        test(`old membership ${outcome} preserves pending ${mutation} serialization and dismissal protection`, async t => {
            const { controller, view, document, requests, added } = setupController(); t.after(() => controller.destroy());
            if (mutation === "rename") {
                const attaching = controller.openMapReference(MEMBERSHIP);
                requests.shift().resolve({ ...MEMBERSHIP, contributorId: "me", contributors: [{ id: "me", name: "Rich" }], layers: [] });
                await attaching;
            }
            const old = controller.showYourLayers();
            if (mutation === "add") {
                const current = controller.showYourLayers(); requests[1].resolve([MEMBERSHIP]); await current;
                view.layerButtons[0].add.dispatchEvent(new Event("click"));
            } else {
                if (mutation === "rename") controller.editContributorName("local");
                else document.querySelector(`#${mutation}-shared-annotation-layer`).dispatchEvent(new Event("click"));
                view.layerName.input.value = "New layer"; view.code.input.value = "ABCDEFGH"; view.name.input.value = "Richard";
                view.submit.focus();
                view.form.dispatchEvent(new Event("submit", { cancelable: true }));
            }
            await Promise.resolve();
            const heldMutation = requests.at(-1);
            assert.notEqual(heldMutation, requests[0]);
            assert.equal(heldMutation.method, mutation === "rename" ? "PATCH" : mutation === "add" ? "GET" : "POST");
            assert.equal(view.cancel.disabled, true);
            const feedback = mutation === "add" ? view.libraryStatus : view.status;
            const status = feedback.textContent;
            for (const deliverClose of document.closeEvents.splice(0)) deliverClose();
            finishList(requests[0], outcome); await old;
            assert.equal(feedback.textContent, status);
            assert.equal(view.cancel.disabled, true);
            assert.equal(view.submit.disabled, true);
            if (mutation === "add") assert.equal(view.layerButtons[0].add.disabled, true);
            if (mutation !== "add") view.dialog.requestClose();
            assert.equal(view.dialog.open, mutation !== "add");
            const count = requests.length;
            await Promise.all([controller.showYourLayers(), controller.connect("join", "ABCDEFGH", "Other"),
                controller.renameContributor("local", "Other"), controller.addJoinedLayer(MEMBERSHIP)]);
            assert.equal(requests.length, count, "the active mutation still excludes every other mutation and list opening");
            heldMutation.reject(new Error("Mutation unavailable"));
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(feedback.textContent, "Mutation unavailable");
            assert.equal(view.cancel.disabled, false);
            assert.equal(view.dialog.open, mutation !== "add");
            if (mutation !== "add") assert.equal(document.activeElement, view.name.input);
            assert.equal(added.length, mutation === "rename" ? 1 : 0);
        });
    }
}

test("refreshing the shared source cannot clear progress on a later Add to map", async t => {
    const { controller, view, requests } = setupController();
    t.after(() => controller.destroy());
    const first = controller.showYourLayers();
    requests[0].resolve([MEMBERSHIP]); await first;
    const refresh = controller.showYourLayers();
    const add = controller.addJoinedLayer(MEMBERSHIP);
    requests[1].resolve([MEMBERSHIP]); await refresh;
    assert.equal(view.libraryStatus.textContent, "Adding layer…");
    assert.equal(view.layerButtons[0].add.disabled, true);
    requests[2].reject(new Error("Offline")); await add;
    assert.equal(view.libraryStatus.textContent, "Offline");
    assert.equal(view.retryList.hidden, true);
    assert.equal(view.layerButtons[0].add.disabled, false);
});

test("shared source keeps search and offers exact map actions for retained memberships", () => {
    const { view, calls } = setup();
    view.showLayers([{ id: "one", name: "<Layer>", joinCode: "ABCDEFGH" },
        { id: "two", name: "Already here", joinCode: "BCDEFGHJ" }]);
    view.syncMapActions(new Map([["two", "my-local-drawing"]]));
    const [available, retained] = view.layerButtons;
    assert.equal(available.row.children[0].textContent, "<Layer>");
    assert.equal(available.reveal.hidden, true);
    assert.equal(retained.add.textContent, "Remove from map");
    view.busy(true);
    assert.ok(view.layerButtons.every(({add, reveal}) => add.disabled && reveal.disabled));
    view.busy(false);
    available.add.dispatchEvent(new Event("click"));
    retained.reveal.dispatchEvent(new Event("click"));
    retained.add.dispatchEvent(new Event("click"));
    assert.deepEqual(calls, [["add", { id: "one", joinCode: "ABCDEFGH" }], ["reveal", "my-local-drawing"], ["remove", "my-local-drawing"]]);
    view.search.value = "already"; view.search.dispatchEvent(new Event("input"));
    view.syncMapActions(new Map());
    assert.equal(available.row.hidden, true);
    assert.equal(retained.row.hidden, false);
    assert.equal(retained.add.textContent, "Add to map");
    assert.equal(view.dialog.open, false);
});

test("first drawing asks only for a name and submits the map's fixed invitation", () => {
    const { view, document, calls } = setup();
    view.open("contribute", "included-layer", "ABCDEFGH");
    assert.equal(view.layerName.hidden, true);
    assert.equal(view.code.hidden, true);
    assert.equal(view.code.input.disabled, true);
    assert.equal(document.activeElement, view.name.input);
    assert.equal(view.submit.textContent, "Join and draw");
    view.name.input.value = "Visitor";
    view.form.dispatchEvent(new Event("submit", { cancelable: true }));
    assert.deepEqual(calls[0], ["contribute", "ABCDEFGH", "Visitor", "included-layer"]);
});

test("create and join ask for a real display name and only the relevant connection field", () => {
    const { view, document, calls } = setup();
    document.querySelector("#create-shared-annotation-layer").dispatchEvent(new Event("click"));
    assert.equal(view.dialog.open, true);
    assert.equal(view.heading.textContent, "Create shared layer");
    assert.equal(view.submit.textContent, "Create shared layer");
    assert.equal(view.code.input.disabled, true);
    assert.equal(view.name.input.required, true);
    view.layerName.input.value = "Watersheds"; view.name.input.value = " Maria ";
    view.form.dispatchEvent(new Event("submit", { cancelable: true }));
    assert.deepEqual(calls[0], ["create", "Watersheds", "Maria", null]);
    view.connected(); assert.equal(view.dialog.open, false);
    view.open("create", "creek", "Meadow survey");
    assert.equal(view.heading.textContent, "Invite contributors");
    assert.equal(view.submit.textContent, "Share drawing");
    view.layerName.input.value = "Creek survey";
    assert.match(view.help.textContent, /Meadow survey.*Drawing layers.*Shared layers/);
    assert.match(view.help.textContent, /saved polygons.*notes.*hidden/);
    assert.match(view.help.textContent, /join code.*join/);
    view.cancel.dispatchEvent(new Event("click"));
    assert.equal(calls.length, 1, "cancel leaves the drawing personal");
    view.open("join");
    assert.equal(view.heading.textContent, "Join shared layer");
    assert.equal(view.layerName.input.disabled, true);
    assert.equal(view.code.input.disabled, false);
    view.code.input.value = "ABCDEFGH";
    view.form.dispatchEvent(new Event("submit", { cancelable: true }));
    assert.deepEqual(calls[1], ["join", "ABCDEFGH", "Maria", null]);
});

test("failed joins retain values and pending connections cannot dismiss the dialog", () => {
    const { view } = setup(); view.open("join");
    view.name.input.value = "Rich"; view.busy(true);
    assert.equal(view.document.activeElement, view.code.input, "Enter in a field keeps focus there");
    let prevented = false; view.dialog.oncancel({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true); assert.equal(view.cancel.disabled, true);
    view.message("That name is already used"); view.busy(false);
    assert.equal(view.dialog.open, true); assert.equal(view.name.input.value, "Rich");
    assert.equal(view.status.textContent, "That name is already used");
    assert.equal(view.submit.disabled, false);
});

test("recovery offers Cancel first and explains the editable personal copy before resuming", () => {
    const {view, document, calls} = setup();
    view.open("recover", "id", "Wetland survey");
    assert.match(view.heading.textContent, /Resume sharing/);
    assert.match(view.help.textContent, /Wetland survey/);
    assert.match(view.help.textContent, /Drawing layers/);
    assert.match(view.help.textContent, /hidden/);
    assert.equal(document.activeElement, view.cancel);
    assert.ok([view.layerName, view.code, view.name].every(field => field.hidden && field.input.disabled));
    view.dialog.requestClose();
    assert.deepEqual(calls, []);
    view.open("recover", "id", "Wetland survey");
    view.form.dispatchEvent(new Event("submit", {cancelable: true}));
    assert.deepEqual(calls, [["recover", "id"]]);
    view.submit.focus();
    view.busy(true);
    view.dialog.requestClose();
    assert.equal(view.dialog.open, true);
    assert.equal(document.activeElement, view.heading);
    view.busy(false);
    view.connected();
    view.open("join");
    assert.equal(view.name.input.disabled, false);
    assert.equal(view.name.hidden, false);
});

test("changing your name prefills only the name and saves to the chosen layer", () => {
    const { view, document, calls } = setup();
    view.open("rename", "layer-one", "Rich");
    assert.equal(view.name.input.value, "Rich");
    assert.equal(document.activeElement, view.name.input);
    assert.equal(view.layerName.input.disabled, true);
    assert.equal(view.code.input.disabled, true);
    assert.equal(view.heading.textContent, "Change your name");
    assert.equal(view.submit.textContent, "Save name");
    view.name.input.value = " Richard ";
    view.form.dispatchEvent(new Event("submit", { cancelable: true }));
    assert.deepEqual(calls, [["rename", "layer-one", "Richard"]]);
    view.message("That name is already used");
    assert.equal(view.name.input.value, " Richard ");
    assert.equal(view.dialog.open, true);
    view.cancel.dispatchEvent(new Event("click"));
    assert.equal(view.dialog.open, false);
    assert.equal(calls.length, 1, "cancel does not submit another change");
    view.open("join");
    assert.equal(view.submit.textContent, "Join shared layer");
    assert.match(view.help.textContent, /Everyone with the code/);
});

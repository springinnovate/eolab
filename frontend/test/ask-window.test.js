import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {initializeAskPanel} from "../src/ask-panel.js";
import {initializeAskWindow} from "../src/ask-window.js";
import {initializeCatalogPaneControls} from "../src/catalog-pane-controller.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";
import {createFakeResizeObservers} from "../test-support/raster/fakes.js";

test("Ask floats beside tools, keeps its position and leaves the map panels open", async () => {
    const doc = new FakeRasterControlDocument();
    const {ResizeObserver, instances} = createFakeResizeObservers();
    const view = Object.assign(new EventTarget(), {innerWidth:1280, innerHeight:800, ResizeObserver});
    doc.defaultView = view;
    const get = id => doc.querySelector("#" + id);
    const panel = get("ask-eolab-page"), launcher = get("open-ask-eolab");
    const restore = get("ask-restore");
    restore.hidden = true;
    const header = doc.createElement("header");
    header.append(get("ask-move"), get("ask-close"), get("ask-minimize"));
    panel.append(header, get("ask-question"));
    const handles = new Map();
    const markup = await readFile(new URL("../index.html", import.meta.url), "utf8");
    for (const [, tag, edges] of markup.matchAll(/<(span|button)\b[^>]*data-ask-resize="([^"]+)"/g)) {
        const handle = tag === "button" ? get("ask-resize") : doc.querySelector(`[data-ask-resize="${edges}"]`);
        handle.tabIndex = tag === "button" ? 0 : -1;
        handle.setAttribute("data-ask-resize", edges);
        handle.setPointerCapture = () => {};
        handles.set(edges, handle);
        panel.append(handle);
    }
    const leftPanel = get("control-panel"), dock = get("map-inspection");
    dock.showPopover();
    dock.getBoundingClientRect = () => ({left:840, width:424, top:16});
    leftPanel.getBoundingClientRect = () => ({right:386, width:370, bottom:240});
    const changes = [];
    const controls = initializeAskWindow(doc, {
        leftPanel, dock, onLaunch:() => changes.push("restore task"),
        onActiveChange:open => changes.push(open), returnFocus:() => launcher.focus(),
    });
    launcher.click();
    assert.deepEqual(changes, ["restore task", true]);
    assert.equal(panel.matches(":popover-open"), true);
    assert.equal(launcher.getAttribute("aria-expanded"), "true");
    const x = parseInt(panel.style.left), y = parseInt(panel.style.top);
    const right = x + parseInt(panel.style.width), bottom = y + parseInt(panel.style.height);
    assert.ok(x > 386 && right < 840);

    const pointer = {isPrimary:true, pointerId:1, button:0, clientX:470, clientY:250};
    // Each drag starts from the same rectangle. Only the named edges should move.
    for (const [edges, dx, dy, expected] of [
        ["top", 20, 30, [x, y + 30, right, bottom]],
        ["bottom", 20, 30, [x, y, right, bottom + 30]],
        ["left", 20, 30, [x + 20, y, right, bottom]],
        ["right", 20, 30, [x, y, right + 20, bottom]],
        ["top left", 20, 30, [x + 20, y + 30, right, bottom]],
        ["top right", 20, 30, [x, y + 30, right + 20, bottom]],
        ["bottom left", 20, 30, [x + 20, y, right, bottom + 30]],
        ["bottom right", 20, 30, [x, y, right + 20, bottom + 30]],
        ["top left", 500, 500, [right - 290, bottom - 315, right, bottom]],
        ["top left", -500, -500, [6, 6, right, bottom]],
        ["bottom right", 500, 500, [x, y, view.innerWidth - 6, view.innerHeight - 6]],
    ]) {
        const handle = handles.get(edges);
        assert.ok(handle, edges);
        handle.dispatchEvent(Object.assign(new Event("pointerdown"), pointer));
        handle.dispatchEvent(Object.assign(new Event("pointermove"), {
            ...pointer, clientX:pointer.clientX + dx, clientY:pointer.clientY + dy,
        }));
        const left = parseInt(panel.style.left), top = parseInt(panel.style.top);
        assert.deepEqual([left, top, left + parseInt(panel.style.width), top + parseInt(panel.style.height)], expected, edges);
        handle.dispatchEvent(Object.assign(new Event("pointermove"), pointer));
        handle.dispatchEvent(new Event("lostpointercapture"));
    }

    const move = get("ask-move");
    const captured = [];
    move.setPointerCapture = id => captured.push(id);
    move.dispatchEvent(Object.assign(new Event("pointerdown"), pointer));
    move.dispatchEvent(Object.assign(new Event("pointermove"), {...pointer, clientX:40, clientY:10}));
    move.dispatchEvent(new Event("lostpointercapture"));
    assert.deepEqual(captured,[1]);
    assert.equal(panel.style.left,"6px");
    assert.equal(panel.style.top,"6px");
    get("ask-resize").dispatchEvent(Object.assign(new Event("keydown"), {key:"ArrowRight",shiftKey:true}));
    assert.equal(panel.style.width,"422px");
    controls.expandForAnswer();
    assert.equal(panel.style.width,"422px", "sending a question must respect an earlier manual resize");
    get("ask-question").value = "Where did it rain?";
    get("ask-minimize").click();
    assert.equal(panel.matches(":popover-open"), false, "Minimizing must clear the floating window from the map");
    assert.equal(launcher.getAttribute("aria-expanded"), "false");
    assert.equal(restore.hidden, false);
    assert.equal(doc.activeElement, restore);
    restore.click();
    assert.equal(restore.hidden, true);
    assert.equal(panel.matches(":popover-open"), true);
    assert.equal(launcher.getAttribute("aria-expanded"), "true");
    assert.equal(doc.activeElement, get("ask-minimize"));
    assert.equal(get("ask-question").value, "Where did it rain?");
    assert.equal(panel.style.left,"6px");
    assert.equal(panel.style.top,"6px");
    assert.equal(panel.style.width,"422px");
    assert.equal(panel.style.height,"454px");
    const recommendation = doc.createElement("button");
    panel.append(recommendation);
    controls.minimizeForMap(recommendation);
    assert.equal(panel.matches(":popover-open"), false);
    assert.equal(restore.hidden, false);
    restore.click();
    assert.equal(doc.activeElement, recommendation);
    assert.equal(get("ask-question").value, "Where did it rain?");
    controls.minimizeForMap(recommendation);
    recommendation.remove();
    restore.click();
    assert.equal(doc.activeElement, get("ask-minimize"));
    view.innerWidth = 320;
    view.innerHeight = 370;
    view.dispatchEvent(new Event("resize"));
    assert.equal(panel.style.width,"308px");
    assert.equal(panel.style.height,"358px");
    assert.equal(dock.matches(":popover-open"), true);
    assert.equal(leftPanel.hidden, false);
    panel.dispatchEvent(Object.assign(new Event("keydown"), {key:"Escape"}));
    assert.equal(doc.activeElement,launcher);
    assert.equal(launcher.getAttribute("aria-expanded"),"false");
    assert.deepEqual(changes, ["restore task",true,false]);

    launcher.click();
    move.dispatchEvent(new Event("dblclick"));
    assert.equal(restore.hidden, false);
    launcher.click();
    assert.equal(restore.hidden, true);
    assert.equal(doc.activeElement, get("ask-question"));
    get("ask-minimize").click();
    controls.close();
    assert.equal(restore.hidden, true);
    assert.equal(doc.activeElement, launcher);
    assert.deepEqual(changes, ["restore task",true,false,"restore task",true,"restore task",false]);
    controls.destroy();
    launcher.click();
    assert.equal(panel.matches(":popover-open"),false);
    assert.equal(instances[0].disconnected,true);
});

test("a cited dataset has room to read and Back restores the same control after either kind of minimization", () => {
    const doc = new FakeRasterControlDocument();
    const {ResizeObserver} = createFakeResizeObservers();
    const view = Object.assign(new EventTarget(), {innerWidth:960, innerHeight:600, ResizeObserver});
    doc.defaultView = view;
    const get = id => doc.querySelector("#" + id);
    const panel = get("ask-eolab-page"), inspector = get("catalog-item-inspector");
    const leftPanel = get("control-panel"), dock = get("map-inspection");
    leftPanel.getBoundingClientRect = () => ({right:310, width:310, bottom:530});
    dock.getBoundingClientRect = () => ({width:0});
    inspector.hidden = get("ask-restore").hidden = true;
    inspector.getBoundingClientRect = () => ({left:310, right:630, top:45, bottom:560});
    const citation = doc.createElement("button");
    citation.isConnected = true;
    panel.append(citation);
    const controls = initializeAskWindow(doc, {leftPanel, dock,
        onLaunch:() => {}, onActiveChange:() => {}, returnFocus:() => {}});
    const details = initializeCatalogPaneControls(doc, () => {}, () => {});
    get("open-ask-eolab").click();
    controls.expandForAnswer();
    for (const width of [960, 1024, 1366, 1920]) {
        view.innerWidth = width;
        view.dispatchEvent(new Event("resize"));
        const original = panel.style.left;
        details.showInspector({
            title:"Rainfall", context:"Dataset details", content:doc.createElement("div"), destination:"AskEO",
            opener:() => controls.restore() ? citation : null,
            onVisibility:visible => controls.setObstruction(visible ? inspector : null),
        });
        assert.equal(doc.activeElement, get("catalog-inspector-heading"));
        assert.equal(panel.matches(":popover-open"), width >= 1366);
        if (width >= 1366) {
            assert.ok(parseInt(panel.style.left) >= 630);
            if (width === 1366) get("ask-minimize").click();
            if (width === 1920) {
                view.innerWidth = 1024;
                view.dispatchEvent(new Event("resize"));
                assert.equal(panel.matches(":popover-open"), false);
                assert.equal(doc.activeElement, get("catalog-inspector-heading"));
                view.innerWidth = width;
            }
        }
        get("catalog-details-back").click();
        assert.equal(panel.matches(":popover-open"), true);
        assert.equal(get("ask-restore").hidden, true);
        assert.equal(doc.activeElement, citation);
        assert.equal(panel.style.left, original);
    }
    controls.close();
    assert.equal(controls.restore(), false);
    controls.destroy();
});

test("the first accepted question expands within the map gap and later questions keep the chosen size", async () => {
    const doc = new FakeRasterControlDocument();
    const {ResizeObserver} = createFakeResizeObservers();
    const view = Object.assign(new EventTarget(), {innerWidth:1440, innerHeight:900, ResizeObserver});
    doc.defaultView = view;
    const get = id => doc.querySelector("#" + id);
    const window = get("ask-eolab-page"), size = get("ask-size");
    const leftPanel = get("control-panel"), dock = get("map-inspection");
    leftPanel.getBoundingClientRect = () => ({right:386, width:370, bottom:240});
    dock.getBoundingClientRect = () => ({left:view.innerWidth - 422, width:406, top:16});
    get("ask-restore").hidden = true;
    get("ask-resize").setAttribute("data-ask-resize", "bottom right");
    const panel = initializeAskPanel(doc, {
        workspace: () => ({layers:[]}),
        onFirstQuestion: () => controls.expandForAnswer(),
        request: async url => url.endsWith("/status") ? Response.json({enabled:true,authorized:true}) :
            new Response(JSON.stringify({type:"done",answer:"Use the rainfall layer.",references:[]}) + "\n"),
    });
    const controls = initializeAskWindow(doc, {
        leftPanel, dock, onLaunch:() => {}, onActiveChange:panel.setActive, returnFocus:() => {},
    });
    get("open-ask-eolab").click();
    await nextEvent();
    /** Submit the draft through the same form that handles Enter and Send question.
     * @param {string} text Draft question, including any whitespace.
     * @returns {void}
     */
    function submit(text) {
        get("ask-question").value = text;
        get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
    }
    submit("   ");
    assert.equal(window.style.width, "390px");
    assert.equal(window.style.height, "454px");
    submit("Where did it rain?");
    assert.equal(window.style.width, "560px");
    assert.equal(window.style.height, "640px");
    assert.equal(size.getAttribute("aria-label"), "Use compact window for AskEO");
    assert.equal(doc.activeElement, get("ask-question"));
    await nextEvent();
    view.innerWidth = 1280;
    view.dispatchEvent(new Event("resize"));
    assert.equal(window.style.width, "448px");
    assert.equal(window.style.left, "398px");
    assert.equal(window.style.height, "640px");
    size.click();
    assert.equal(window.style.width, "390px");
    assert.equal(size.getAttribute("aria-label"), "Expand AskEO");
    get("ask-resize").dispatchEvent(Object.assign(new Event("keydown"), {key:"ArrowRight",shiftKey:true}));
    submit("Which month?");
    await nextEvent();
    assert.equal(window.style.width, "422px");
    assert.equal(window.style.height, "454px");
    size.click();
    get("ask-minimize").click();
    get("ask-restore").click();
    assert.equal(window.style.width, "448px");
    size.click();
    assert.equal(window.style.width, "422px");
    controls.destroy();
    panel.destroy();
});

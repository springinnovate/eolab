import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {initializeAskWindow} from "../src/ask-window.js";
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

import assert from "node:assert/strict";
import test from "node:test";
import {initializeAskWindow} from "../src/ask-window.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";
import {createFakeResizeObservers} from "../test-support/raster/fakes.js";

test("Ask floats beside tools, keeps its position and leaves the map panels open", () => {
    const doc = new FakeRasterControlDocument();
    const {ResizeObserver, instances} = createFakeResizeObservers();
    const view = Object.assign(new EventTarget(), {innerWidth:1280, innerHeight:800, ResizeObserver});
    doc.defaultView = view;
    const get = id => doc.querySelector("#" + id);
    const panel = get("ask-eolabs-page"), launcher = get("open-ask-eolabs");
    const header = doc.createElement("header");
    header.offsetHeight = 44;
    header.append(get("ask-move"), get("ask-close"), get("ask-minimize"), get("ask-restore"));
    panel.append(header, get("ask-question"), get("ask-resize"));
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
    assert.ok(parseInt(panel.style.left) > 386 && parseInt(panel.style.left) + parseInt(panel.style.width) < 840);

    const move = get("ask-move");
    const captured = [];
    move.setPointerCapture = id => captured.push(id);
    const pointer = {isPrimary:true, pointerId:1, button:0, clientX:470, clientY:250};
    move.dispatchEvent(Object.assign(new Event("pointerdown"), pointer));
    move.dispatchEvent(Object.assign(new Event("pointermove"), {...pointer, clientX:40, clientY:10}));
    move.dispatchEvent(new Event("lostpointercapture"));
    assert.deepEqual(captured,[1]);
    assert.equal(panel.style.left,"6px");
    assert.equal(panel.style.top,"6px");
    get("ask-resize").dispatchEvent(Object.assign(new Event("keydown"), {key:"ArrowRight",shiftKey:true}));
    assert.equal(panel.style.width,"422px");
    get("ask-minimize").click();
    assert.equal(panel.style.height,"48px");
    assert.equal(doc.activeElement, get("ask-restore"));
    get("ask-restore").click();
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
    controls.destroy();
    launcher.click();
    assert.equal(panel.matches(":popover-open"),false);
    assert.equal(instances[0].disconnected,true);
});

import assert from "node:assert/strict";
import test from "node:test";
import {initializeAskNavigation} from "../src/ask-navigation.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";
import {createFakeResizeObservers} from "../test-support/raster/fakes.js";

/** @typedef {import("../test-support/raster/fake-controls-document.js").FakeRasterControlElement} Control */

/**
 * Lay out question and answer sections in a scrolling window. The bottom action takes 30 pixels when shown.
 * @returns {{doc:FakeRasterControlDocument, get:(id:string)=>Control, transcript:Control,
 *   navigation:ReturnType<typeof initializeAskNavigation>, addAnswer:(height:number)=>Control,
 *   observer:{resize:(width:number)=>void, disconnected:boolean}}} Controls with measurable answer positions.
 */
function mountConversation() {
    const doc = new FakeRasterControlDocument();
    const {ResizeObserver, instances} = createFakeResizeObservers();
    doc.defaultView.ResizeObserver = ResizeObserver;
    const get = id => doc.querySelector("#ask-" + id);
    const transcript = get("transcript");
    const edge = get("edge-nav");
    const top = 75;
    transcript.offsetHeight = 200;
    transcript.getBoundingClientRect = () => ({top});
    let scrollTop = 0;
    Object.defineProperty(edge, "offsetHeight", {get: () => edge.hidden ? 0 : 30});
    Object.defineProperties(transcript, {
        clientHeight: {get: () => transcript.hidden ? 0 : transcript.offsetHeight - edge.offsetHeight},
        scrollHeight: {get: () => transcript.children.reduce((total, section) => total + section.offsetHeight, 0)},
        scrollTop: {
            get: () => scrollTop,
            set: value => {scrollTop = Math.max(0, Math.min(value, transcript.scrollHeight - transcript.clientHeight));},
        },
    });
    const navigation = initializeAskNavigation(doc);

    /** Append a question and start its answer, allowing subsequent changes to its height.
     * @param {number} height Starting reply height in pixels.
     * @returns {Control} New assistant section.
     */
    function addAnswer(height) {
        const question = doc.createElement("section");
        question.offsetHeight = 40;
        const answer = doc.createElement("section");
        answer.offsetHeight = height;
        const offset = transcript.scrollHeight + question.offsetHeight;
        answer.getBoundingClientRect = () => ({
            top: top + offset - transcript.scrollTop,
            height: answer.offsetHeight,
            bottom: top + offset + answer.offsetHeight - transcript.scrollTop,
        });
        transcript.append(question, answer);
        navigation.begin(answer);
        return answer;
    }
    return {doc, get, transcript, navigation, addAnswer, observer: instances[0]};
}

test("jump to the edges of the selected answer without including its question or the next turn", () => {
    const {doc, get, transcript, navigation, addAnswer} = mountConversation();
    addAnswer(520);
    navigation.finish();
    addAnswer(450);
    navigation.finish();
    assert.equal(get("index").textContent, "Answer 2 of 2");
    assert.equal(get("next").disabled, true);
    assert.equal(transcript.scrollTop, 600);
    assert.equal(get("edge-nav").hidden, false);
    assert.equal(get("start").disabled, true);
    assert.equal(get("end").disabled, false);
    get("end").click();
    assert.equal(get("edge-nav").hidden, false);
    assert.equal(get("start").disabled, false);
    assert.equal(get("end").disabled, true);
    get("prev").click();
    transcript.dispatchEvent(new Event("scroll"));
    assert.equal(get("index").textContent, "Answer 1 of 2");
    assert.equal(get("prev").disabled, true);
    assert.equal(transcript.scrollTop, 40);
    // An enlarged viewport clamps scrollTop before the resize notification can arrive.
    transcript.offsetHeight = 1200;
    transcript.scrollTop = 0;
    transcript.dispatchEvent(new Event("scroll"));
    assert.equal(get("index").textContent, "Answer 1 of 2");
    assert.equal(get("edge-nav").hidden, true);
    transcript.offsetHeight = 200;
    navigation.refresh();
    assert.equal(transcript.scrollTop, 40);
    assert.equal(get("edge-nav").hidden, false);
    assert.equal(get("start").disabled, true);
    assert.equal(get("end").disabled, false);
    get("end").focus();
    get("end").click();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 560);
    assert.equal(get("edge-nav").hidden, false);
    assert.equal(doc.activeElement, get("start"));
    get("next").click();
    assert.equal(transcript.scrollTop, 600);
    get("end").click();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 1050);
    get("start").click();
    assert.equal(transcript.scrollTop, 600);
});

test("a footnote keeps its own answer and reading position while another answer streams", () => {
    const {doc, get, transcript, navigation, addAnswer} = mountConversation();
    const answer = addAnswer(520);
    const row = doc.createElement("div");
    answer.append(row);
    navigation.finish();
    const live = addAnswer(60);
    row.scrollIntoView = () => { transcript.scrollTop = 365; };
    navigation.jumpToReference(1, row);
    assert.equal(transcript.scrollTop, 365);
    transcript.dispatchEvent(new Event("scroll"));
    live.offsetHeight += 500;
    navigation.update();
    assert.equal(get("index").textContent, "Answer 1 of 2");
    assert.equal(transcript.scrollTop, 365);
    get("start").click();
    assert.equal(transcript.scrollTop, 40);
    navigation.destroy();
});

test("returning to an expanded result restores its answer and precise reading position", () => {
    const {doc, get, transcript, navigation, addAnswer} = mountConversation();
    const first = addAnswer(670);
    const disclosure = doc.createElement("details"), button = doc.createElement("button");
    disclosure.open = true;
    disclosure.append(button);
    first.append(disclosure);
    button.getBoundingClientRect = () => ({top:first.getBoundingClientRect().top + 465});
    navigation.finish();
    transcript.scrollTop = 405;
    transcript.dispatchEvent(new Event("scroll"));
    const restore = navigation.captureReference(button);
    addAnswer(490);
    navigation.finish();
    assert.equal(get("index").textContent, "Answer 2 of 2");
    assert.equal(restore(), button);
    assert.equal(get("index").textContent, "Answer 1 of 2");
    assert.equal(transcript.scrollTop, 405);
    assert.equal(disclosure.open, true);
    disclosure.replaceChildren();
    assert.equal(restore(), null);
    navigation.destroy();
});

test("scrolling up pauses live text and following again includes final actions without taking tool focus", () => {
    const {doc, get, transcript, navigation, addAnswer} = mountConversation();
    const tool = doc.querySelector("#histogram-area-box");
    tool.focus();
    const answer = addAnswer(60);
    assert.equal(get("edge-nav").hidden, true, "no jump is needed while the whole live answer fits");
    // A shorter preview can clamp the scroll position while the question still overflows.
    answer.offsetHeight = 188;
    navigation.update();
    answer.offsetHeight = 170;
    transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight;
    transcript.dispatchEvent(new Event("scroll"));
    answer.offsetHeight = 320;
    navigation.update();
    answer.offsetHeight += 100;
    navigation.update();
    assert.equal(transcript.scrollTop, 40, "the beginning of a long reply stays visible until the reader follows it");
    assert.equal(get("end span").textContent, "Follow live answer");
    get("end").click();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 460);
    transcript.scrollTop = 120;
    // The next chunk can arrive before the browser dispatches the scroll event.
    answer.offsetHeight += 75;
    navigation.update();
    assert.equal(transcript.scrollTop, 120);
    transcript.dispatchEvent(new Event("scroll"));
    assert.equal(get("start").disabled, false);
    assert.equal(get("end").disabled, false);
    assert.equal(get("end span").textContent, "Follow live answer");
    assert.equal(get("edge-nav").hidden, false);
    get("end").click();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 535);
    answer.offsetHeight += 50;
    navigation.finish();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 585);
    assert.equal(get("end span").textContent, "Jump to end of answer");
    assert.equal(doc.activeElement, tool);
});

test("a short wait below a long reply does not start following the next answer", () => {
    const {addAnswer, navigation, transcript} = mountConversation();
    addAnswer(400);
    navigation.finish();
    const next = addAnswer(60);
    // The browser clamps the scroll offset when the previous answer's jump row disappears.
    transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight;
    transcript.dispatchEvent(new Event("scroll"));
    next.offsetHeight = 460;
    navigation.finish();
    assert.equal(next.getBoundingClientRect().top, transcript.getBoundingClientRect().top);
    navigation.destroy();
});

test("reading an older answer survives streaming, resizing, reopening and cancellation", () => {
    const {get, transcript, addAnswer, navigation, observer} = mountConversation();
    addAnswer(400);
    navigation.finish();
    const live = addAnswer(560);
    transcript.scrollTop = 125;
    transcript.dispatchEvent(new Event("scroll"));
    assert.equal(get("index").textContent, "Answer 1 of 2");
    assert.equal(get("end span").textContent, "Jump to end of answer");
    live.offsetHeight += 170;
    navigation.update();
    assert.equal(transcript.scrollTop, 125);
    get("end").click();
    transcript.offsetHeight = 270;
    observer.resize(410);
    assert.equal(transcript.scrollTop + transcript.clientHeight, 440);
    transcript.hidden = true;
    transcript.scrollTop = 0;
    navigation.update();
    transcript.hidden = false;
    navigation.refresh();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 440);
    transcript.replaceChildren(...transcript.children.slice(0, 2));
    navigation.discard();
    assert.equal(get("index").textContent, "Answer 1 of 1");
    assert.equal(get("next").disabled, true);
    navigation.destroy();
    assert.equal(observer.disconnected, true);
    get("start").click();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 440);
});

test("expanding results keeps the reader by the group with a way to reach the new end", () => {
    const {get, transcript, navigation, addAnswer} = mountConversation();
    const answer = addAnswer(260);
    navigation.finish();
    const position = transcript.scrollTop;
    answer.offsetHeight += 700;
    navigation.resizeAnswer();
    assert.equal(transcript.scrollTop, position);
    assert.equal(get("edge-nav").hidden, false);
    get("end").click();
    assert.equal(transcript.scrollTop + transcript.clientHeight, 1000);
    navigation.destroy();
});

test("an explicit start stays put as a live reply grows and finishes", () => {
    const {doc, get, addAnswer, navigation, transcript} = mountConversation();
    const answer = addAnswer(300);
    get("end").click();
    get("start").focus();
    get("start").click();
    answer.offsetHeight = 450;
    navigation.update();
    assert.equal(transcript.scrollTop, 40);
    navigation.finish();
    assert.equal(transcript.scrollTop, 40);
    assert.equal(get("start").disabled, true);
    assert.equal(get("end").disabled, false);
    assert.equal(doc.activeElement, get("end"));
    // The answer fits only when the jump row gives its space back.
    transcript.offsetHeight = 460;
    navigation.refresh();
    assert.equal(get("edge-nav").hidden, true);
    assert.equal(doc.activeElement, transcript);
});

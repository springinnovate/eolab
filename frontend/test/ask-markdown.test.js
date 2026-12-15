import assert from "node:assert/strict";
import test from "node:test";
import { getAskMarkdownText, renderAskMarkdown } from "../src/ask-markdown.js";
import { FakeRasterControlDocument } from "../test-support/raster/fake-controls-document.js";

/** Read the text shown by the fake DOM, including text on either side of inline formatting.
 * @param {import("../test-support/raster/fake-controls-document.js").FakeRasterControlElement} node Rendered answer or descendant.
 * @returns {string} Visible text in document order.
 */
function visibleText(node) {
    return node.textContent + node.children.map(visibleText).join("");
}

test("format one answer while preserving citations, nested steps and dataset names", () => {
    const answer = new FakeRasterControlDocument().createElement("div");
    renderAskMarkdown(answer, [
        "### Read the histogram", "",
        "Use **Raster histogram** [1] for _rainfall_ on rain_mm_2020.", "",
        "1. Choose **Sampling box**.",
        "   - Set `Box width` to 10 km.",
        "2. Click a location", "   on the **map**.", "",
        "> Keep the *same* year.", "",
        "To compare", "two places, repeat step 2.",
        "", "Compare `[1]` with values[1] and [2021]. Keep [1](example) literal.",
    ].join("\r\n"), [{label:"Jump to Raster histogram, answer 1", jump:() => {}}]);
    assert.equal(visibleText(answer.querySelector("h4")), "Read the histogram");
    assert.equal(visibleText(answer.querySelector("p")), "Use Raster histogram [1] for rainfall on rain_mm_2020.");
    assert.deepEqual(answer.querySelectorAll("strong").map(visibleText), ["Raster histogram", "Sampling box", "map"]);
    assert.deepEqual(answer.querySelectorAll("em").map(visibleText), ["rainfall", "same"]);
    assert.equal(visibleText(answer.querySelector("ol").querySelector("ul").querySelector("code")), "Box width");
    assert.equal(visibleText(answer.querySelectorAll("li").at(-1)), "Click a location on the map.");
    assert.equal(visibleText(answer.querySelector("blockquote")), "Keep the same year.");
    assert.equal(visibleText(answer.querySelectorAll("p").at(-2)), "To compare two places, repeat step 2.");
    assert.equal(visibleText(answer.querySelectorAll("p").at(-1)), "Compare [1] with values[1] and [2021]. Keep [1](example) literal.");
    assert.deepEqual(answer.querySelectorAll("sup").map(visibleText), ["[1]"]);
    assert.equal(answer.querySelector("p").querySelector("sup").querySelector("button").textContent, "[1]");
    assert.equal(getAskMarkdownText(answer), [
        "Read the histogram", "",
        "Use Raster histogram [1] for rainfall on rain_mm_2020.", "",
        "1. Choose Sampling box.",
        "  • Set Box width to 10 km.",
        "2. Click a location on the map.", "",
        "Keep the same year.", "",
        "To compare two places, repeat step 2.", "",
        "Compare [1] with values[1] and [2021]. Keep [1](example) literal.",
    ].join("\n"));
});

test("complete a streamed table and unfinished emphasis without duplicating earlier text", () => {
    const answer = new FakeRasterControlDocument().createElement("div");
    const initial = "| To find | Choose |\n| --- | --- |\n| Middle | **Med";
    renderAskMarkdown(answer, initial);
    assert.match(visibleText(answer), /Med$/);
    renderAskMarkdown(answer, initial + "ian** |\n| Mean \\| average | **Mean** |\n\nNext step [2]");
    assert.equal(answer.querySelectorAll("table").length, 1);
    assert.deepEqual(answer.querySelectorAll("th").map(visibleText), ["To find", "Choose"]);
    assert.deepEqual(answer.querySelectorAll("td").map(visibleText), ["Middle", "Median", "Mean | average", "Mean"]);
    assert.deepEqual(answer.querySelectorAll("strong").map(visibleText), ["Median", "Mean"]);
    assert.equal(visibleText(answer.querySelector("p")), "Next step [2]");
    assert.equal(getAskMarkdownText(answer), "To find\tChoose\nMiddle\tMedian\nMean | average\tMean\n\nNext step [2]");
});

test("assistant text cannot create actions, markup, or external resources", () => {
    const answer = new FakeRasterControlDocument().createElement("div");
    const literal = "<b>mm</b> [1] <button>Add to map</button> [open](https://example.org) ![map](image.png)";
    const code = "<img src=x>\n**not bold**";
    renderAskMarkdown(answer, literal + "\n\n```html\n" + code);
    assert.equal(visibleText(answer.querySelector("p")), literal);
    assert.equal(answer.querySelector("sup"), null);
    assert.equal(visibleText(answer.querySelector("pre").querySelector("code")), code);
    assert.equal(getAskMarkdownText(answer), literal + "\n\n" + code);
    for (const tag of ["b", "button", "a", "img", "strong"]) assert.equal(answer.querySelector(tag), null);
});

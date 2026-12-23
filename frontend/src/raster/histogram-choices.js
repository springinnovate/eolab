/** Native single-choice controls for the filters and scales on independent histogram cards. */
let nextGroup = 0;

/**
 * Create a labeled radio group whose keyboard selection stays within this chart.
 * @param {Document} doc Document containing the chart.
 * @param {string} name Accessible group name including the target layer when available.
 * @param {string[][]} choices Pairs of stored value and visible caption.
 * @return {{root:HTMLDivElement,inputs:HTMLInputElement[],captions:HTMLSpanElement[]}} Controls in display order.
 */
export function createHistogramChoices(doc, name, choices) {
    const root = doc.createElement("div");
    root.className = "histogram-choices";
    root.setAttribute("role", "radiogroup");
    root.setAttribute("aria-label", name);
    const group = "histogram-choice-" + ++nextGroup;
    const inputs = [];
    const captions = [];
    for (const [value, caption] of choices) {
        const option = doc.createElement("label");
        const input = doc.createElement("input");
        input.type = "radio";
        input.name = group;
        input.value = value;
        const text = doc.createElement("span");
        text.textContent = caption;
        option.append(input, text);
        root.append(option);
        inputs.push(input);
        captions.push(text);
    }
    return {root, inputs, captions};
}

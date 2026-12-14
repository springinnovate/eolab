/** Format Ask answers using a small set of text-only Markdown elements. */

const LIST_ITEM = /^(\s*)(?:[-*+]|(\d{1,9})[.)])\s+(.+)$/;
const HEADING = /^#{1,6}\s+(.+)$/;
const FENCE = /^(`{3,}|~{3,})/;

/**
 * Format inline text and raise numbered citations without creating links or interpreting HTML.
 * Incomplete delimiters stay literal until their closing half arrives.
 * @param {HTMLElement} parent Empty element for this text.
 * @param {string} text Paragraph, heading, list item or cell contents.
 * @param {number} referenceCount Number of verified suggestion rows below this answer.
 * @returns {void}
 */
function formatText(parent, text, referenceCount) {
    const doc = parent.ownerDocument;
    /** @type {Array<string|HTMLElement>} */
    let parts = [];
    /** @type {Array<{marker:string, parts:Array<string|HTMLElement>}>} */
    const open = [];
    let start = 0;
    for (const token of text.matchAll(/\\[\\`*_~|]|`[^`]+`|\*{1,3}|_{1,3}|~~|(?<!\S)\[([1-9]\d*)\](?!\()/g)) {
        const [marker, citationNumber] = token;
        if (citationNumber && Number(citationNumber) > referenceCount) continue;
        const before = text[token.index - 1] ?? "";
        const after = text[token.index + marker.length] ?? "";
        if (marker.startsWith("_") && /\w/.test(before) && /\w/.test(after)) continue;
        if (token.index > start) parts.push(text.slice(start, token.index));
        start = token.index + marker.length;
        if (citationNumber) {
            const citation = doc.createElement("sup");
            citation.textContent = marker;
            parts.push(citation);
        } else if (marker.startsWith("\\")) {
            parts.push(marker[1]);
        } else if (marker.startsWith("`")) {
            const code = doc.createElement("code");
            code.textContent = marker.slice(1, -1);
            parts.push(code);
        } else if (marker === open.at(-1)?.marker && before.trim()) {
            const span = doc.createElement(marker === "~~" ? "del" : marker.length === 1 ? "em" : "strong");
            const content = marker.length === 3 ? doc.createElement("em") : span;
            if (parts.length === 1 && typeof parts[0] === "string") content.textContent = parts[0];
            else content.append(...parts);
            if (content !== span) span.append(content);
            parts = open.pop().parts;
            parts.push(span);
        } else if (after.trim() && !open.some(frame => frame.marker === marker)) {
            open.push({ marker, parts });
            parts = [];
        } else parts.push(marker);
    }
    if (!start) {
        parent.textContent = text;
        return;
    }
    if (start < text.length) parts.push(text.slice(start));
    while (open.length) {
        const outer = open.pop();
        outer.parts.push(outer.marker, ...parts);
        parts = outer.parts;
    }
    parent.append(...parts);
}

/** Split a row at unescaped pipes, with or without outer separators.
 * @param {string} line One table row.
 * @returns {string[]} Cells in display order.
 */
function tableCells(line) {
    return line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim());
}

/** Render the header and available rows of a table, including the last partial row.
 * @param {HTMLElement} container Answer body.
 * @param {string[]} lines Answer lines.
 * @param {number} start Header row index.
 * @param {number} referenceCount Number of verified suggestions for citations in cells.
 * @returns {number} First line after the table.
 */
function appendTable(container, lines, start, referenceCount) {
    const doc = container.ownerDocument;
    const viewport = doc.createElement("div");
    viewport.className = "ask-table";
    const table = doc.createElement("table");
    const header = doc.createElement("thead");
    const body = doc.createElement("tbody");
    table.append(header, body);
    viewport.append(table);
    container.append(viewport);
    let index = start;
    while (index < lines.length && lines[index].includes("|")) {
        const row = doc.createElement("tr");
        for (const value of tableCells(lines[index])) {
            const cell = doc.createElement(index === start ? "th" : "td");
            formatText(cell, value, referenceCount);
            row.append(cell);
        }
        (index === start ? header : body).append(row);
        index += index === start ? 2 : 1;
    }
    return index;
}

/** Group adjacent steps by indentation so substeps stay under their parent.
 * @param {HTMLElement} container Answer body.
 * @param {string[]} lines Answer lines.
 * @param {number} start First list item index.
 * @param {number} referenceCount Number of verified suggestions for citations in steps.
 * @returns {number} First line after the list.
 */
function appendList(container, lines, start, referenceCount) {
    const doc = container.ownerDocument;
    /** @type {Array<{indent:number, tag:string, list:HTMLElement, item:HTMLElement}>} */
    const levels = [];
    let index = start;
    for (; index < lines.length; index++) {
        const match = LIST_ITEM.exec(lines[index]);
        if (!match) {
            if (!lines[index].trim() && LIST_ITEM.test(lines[index + 1] ?? "")) continue;
            break;
        }
        const [, spaces, number, text] = match;
        const indent = spaces.length;
        const tag = number ? "ol" : "ul";
        while (levels.at(-1)?.indent > indent) levels.pop();
        if (levels.at(-1)?.indent === indent && levels.at(-1).tag !== tag) levels.pop();
        const item = doc.createElement("li");
        if (levels.at(-1)?.indent !== indent) {
            const list = doc.createElement(tag);
            if (number && number !== "1") list.setAttribute("start", number);
            (levels.at(-1)?.item ?? container).append(list);
            levels.push({ indent, tag, list, item });
        }
        const level = levels.at(-1);
        level.item = item;
        level.list.append(item);
        const content = [text];
        while (/^\s+\S/.test(lines[index + 1] ?? "") && !LIST_ITEM.test(lines[index + 1])) {
            content.push(lines[++index].trim());
        }
        formatText(item, content.join(" "), referenceCount);
    }
    return index;
}

/**
 * Replace an assistant answer's body with its current Markdown, including a partial streamed answer.
 * Only presentation elements are created. Verified recommendation controls live outside this body.
 * @param {HTMLElement} container The answer's dedicated .ask-markdown element.
 * @param {string} text All answer text received so far.
 * @param {number} [referenceCount=0] Number of verified suggestion rows. Leave at zero while streaming.
 * @returns {void}
 */
export function renderAskMarkdown(container, text, referenceCount = 0) {
    const doc = container.ownerDocument;
    container.replaceChildren();
    const lines = text.split(/\r\n?|\n/);
    let index = 0;
    while (index < lines.length) {
        const line = lines[index].trim();
        const fence = FENCE.exec(line);
        const heading = HEADING.exec(line);
        if (!line) {
            index++;
        } else if (fence) {
            const start = ++index;
            while (index < lines.length && !lines[index].trim().startsWith(fence[1])) index++;
            const pre = doc.createElement("pre");
            const code = doc.createElement("code");
            code.textContent = lines.slice(start, index).join("\n");
            pre.append(code);
            container.append(pre);
            index++;
        } else if (heading) {
            const title = doc.createElement("h4");
            formatText(title, heading[1].replace(/\s+#+$/, ""), referenceCount);
            container.append(title);
            index++;
        } else if (LIST_ITEM.test(lines[index])) {
            index = appendList(container, lines, index, referenceCount);
        } else if (line.includes("|") && lines[index + 1]?.includes("|") &&
            tableCells(lines[index + 1]).every(cell => /^:?-+:?$/.test(cell))) {
            index = appendTable(container, lines, index, referenceCount);
        } else {
            const quote = line.startsWith(">");
            const block = doc.createElement(quote ? "blockquote" : "p");
            const content = [line];
            index++;
            while (index < lines.length) {
                const next = lines[index].trim();
                if (!next || next.startsWith(">") !== quote || HEADING.test(next) || FENCE.test(next) ||
                    LIST_ITEM.test(next) || next.includes("|")) break;
                content.push(next);
                index++;
            }
            formatText(block, content.map(part => part.replace(/^> ?/, "")).join(" "), referenceCount);
            container.append(block);
        }
    }
}

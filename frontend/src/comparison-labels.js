/** Shorten repeated display text without using names as layer identities. */

/**
 * @typedef {Object} ComparisonLabel
 * @property {string} text Distinguishing text, or the unmodified label.
 * @property {string} context Common wording with gaps or the projection details after a title separator.
 * @property {string[]} parts Differing words in their original order.
 */

/**
 * Identify differences in families of long, equally structured names. Only
 * literal, matching words are factored out. Never interpret dates or variables.
 * Keep a name intact if its shortened form would name another layer too.
 * @param {readonly string[]} labels Names in display order, including repeated copies.
 * @return {ComparisonLabel[]} One display suggestion per input, in the same order.
 */
export function comparisonLabels(labels) {
    const captions = labels.map(text => ({text, context: "", parts: []}));
    const families = new Map();
    labels.forEach((label, index) => {
        if (label.length < 36 || /\s{2}|^\s|\s$/.test(label)) return;
        const words = label.split(" ");
        const family = [words.length, ...words.slice(0, 3)].join(" ");
        if (!families.has(family)) families.set(family, []);
        families.get(family).push({index, words});
    });
    for (const family of families.values()) {
        if (family.length < 2) continue;
        const template = family[0].words;
        const slots = template.flatMap((word, i) => family.some(row => row.words[i] !== word) ? [i] : []);
        if (!slots.length || slots.length > 3) continue;
        const context = template.map((word, i) => slots.includes(i) ? "…" : word).join(" ");
        for (const {index, words} of family) {
            const parts = slots.map(i => words[i].replace(/^\((.+)\)$/, "$1"));
            const text = parts.length === 1 ? parts[0] + " · " + labels[index] : parts.join(" · ");
            captions[index] = {text, context: parts.length === 1 ? "" : context, parts};
        }
    }
    // Catalog titles often separate the measurement from its projection details.
    const names = new Set(labels);
    const counts = new Map();
    for (const caption of captions) {
        if (!caption.parts.length && caption.text.length > 48 && caption.text.includes(" — ")) {
            const separator = caption.text.indexOf(" — ");
            caption.context = caption.text.slice(separator + 3);
            caption.text = caption.text.slice(0, separator);
        }
        counts.set(caption.text, (counts.get(caption.text) ?? 0) + 1);
    }
    return captions.map((caption, index) => counts.get(caption.text) > 1 || names.has(caption.text)
        ? {text: labels[index], context: "", parts: []} : caption);
}

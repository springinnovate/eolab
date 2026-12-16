/** Distinguish equally named raster inputs without changing their identifiers or order. */

/** Number repeated names by original source, reserving numbered names the user already chose.
 * Independent views of the same source use view keys to break ties.
 * @param {Map<string,{label:string,identity?:string}>} choices Entries keyed by source, or by view with the source identity supplied.
 * @return {Map<string,string>} Replacement labels for the entries whose names repeat.
 */
export function getNumberedRasterLabels(choices) {
    const keysByLabel = new Map();
    for (const [key, {label}] of choices) {
        if (!keysByLabel.has(label)) keysByLabel.set(label, []);
        keysByLabel.get(label).push(key);
    }
    const replacements = new Map();
    for (const [label, keys] of keysByLabel) {
        if (keys.length === 1) continue;
        let number = 1;
        keys.sort((a, b) => {
            const left = choices.get(a).identity ?? a, right = choices.get(b).identity ?? b;
            return left === right ? a.localeCompare(b) : left < right ? -1 : 1;
        });
        for (const key of keys) {
            while (keysByLabel.has(`${label} (${number})`)) number++;
            replacements.set(key, `${label} (${number})`);
            number++;
        }
    }
    return replacements;
}

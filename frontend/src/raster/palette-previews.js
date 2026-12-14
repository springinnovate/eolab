/** Show the palette colors on a native select and its named options.
 * @param {HTMLSelectElement} select Flat list of raster palette choices.
 * @param {(name:string) => string} imageFor CSS image for a palette at the current thresholds.
 * @return {void}
 */
export function showPalettePreviews(select, imageFor) {
    select.classList.add("raster-palette-select");
    for (const option of select.children) {
        const image = imageFor(option.value);
        option.style.setProperty("--palette-preview", image);
        if (option.value === select.value) select.style.setProperty("--palette-preview", image);
    }
}

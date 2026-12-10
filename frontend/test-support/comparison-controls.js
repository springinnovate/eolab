/** Interact with the feature comparison through its dock and rendered plots. */
/** @typedef {import("./raster/fake-controls-document.js").FakeRasterControlDocument} TestDocument */
/** @typedef {import("./raster/fake-controls-document.js").FakeRasterControlElement} TestElement */

/** Return a named comparison dock control.
 * @param {TestDocument} doc Comparison document.
 * @param {string} suffix Control name following vector-time-series-.
 * @return {TestElement} Dock control.
 */
export function compareControl(doc, suffix) {
  return doc.querySelector("#vector-time-series-" + suffix);
}

/** Read the displayed text from a fake cell or button, including its descendants.
 * @param {TestElement} element Rendered element.
 * @return {string} Visible text in document order.
 */
export function displayedText(element) {
  return element.textContent + element.children.map(displayedText).join("");
}

/** Choose an X attribute or display identity through its labeled radio control.
 * @param {TestDocument} doc Comparison document.
 * @param {"x"|"label"} axis Picker to use.
 * @param {string} name Visible field or Feature order.
 * @return {void}
 */
export function chooseComparisonField(doc, axis, name) {
  compareControl(doc, axis + "-button").click();
  const search = compareControl(doc, axis + "-search");
  search.value = name;
  search.dispatchEvent(new Event("input"));
  const labels = compareControl(doc, axis + "-list").querySelectorAll("label");
  const option = labels.find(label => displayedText(label) === name)?.querySelector("input");
  if (!option) throw new Error("Field not offered in " + axis + " picker: " + name);
  option.checked = true;
  option.dispatchEvent(new Event("change"));
}

/** Replace the Y fields through the comparison's numeric checkboxes.
 * @param {TestDocument} doc Comparison document.
 * @param {...string} names Exact requested field names.
 * @return {void}
 */
export function setComparisonY(doc, ...names) {
  const fields = compareControl(doc, "field-list");
  for (const box of fields.querySelectorAll("input")) {
    const checked = names.includes(box.value);
    if (Boolean(box.checked) === checked) continue;
    box.checked = checked;
    box.dispatchEvent(new Event("change"));
  }
}

/** Return a field's mounted chart card or the first displayed comparison.
 * @param {TestDocument} doc Comparison document.
 * @param {string} [field] Selected Y field.
 * @return {TestElement} Displayed field card.
 */
export function compareCard(doc, field) {
  const cards = compareControl(doc, "plots").children;
  const card = field ? cards.find(child => child.getAttribute("data-field") === field) : cards[0];
  if (!card) throw new Error("Missing comparison plot: " + (field ?? "(first)"));
  return card;
}

/** Return the actual SVG for a plotted comparison field.
 * @param {TestDocument} doc Comparison document.
 * @param {string} [field] Selected Y field.
 * @return {TestElement} SVG holding the plotted observations.
 */
export function compareChart(doc, field) {
  return compareCard(doc, field).querySelector("svg");
}

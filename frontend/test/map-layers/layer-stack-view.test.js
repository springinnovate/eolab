import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { AnnotationLayerControls } from "../../src/annotations/layer-controls.js";
import { AnnotationModel } from "../../src/annotations/model.js";
import { MapLayerStackView } from "../../src/map-layers/layer-stack-view.js";

/** Minimal DOM element used by the raster layer-stack view tests. */
class FakeLayerStackElement extends EventTarget {
  /**
   * Create one mutable DOM-like element.
   *
   * @param {string} tagName HTML tag name.
   * @param {FakeLayerStackDocument} documentContext Owning fake document.
   */
  constructor(tagName, documentContext) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = documentContext;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.textContent = "";
    this.title = "";
    this.type = "";
    this.name = "";
    this.scrollTop = 0;
    this.offsetHeight = 0;
    this.capturedPointerId = null;
    this._classNames = new Set();
    this.classList = {
      add: (...classNames) => {
        for (const className of classNames) this._classNames.add(className);
      },
      contains: (className) => this._classNames.has(className),
      remove: (...classNames) => {
        for (const className of classNames) this._classNames.delete(className);
      },
      toggle: (className, force) => {
        const shouldAdd = force ?? !this._classNames.has(className);
        if (shouldAdd) {
          this._classNames.add(className);
        } else {
          this._classNames.delete(className);
        }
        return shouldAdd;
      },
    };
  }

  /** @param {FakeLayerStackElement|null} node Possible descendant. @return {boolean} Whether this subtree contains it. */
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }

  /** Match the tags, classes and action attributes used by layer controls.
   * @param {string} selector One selector without combinators.
   * @return {boolean} Whether the current element matches.
   */
  matches(selector) {
    const action = /^\[data-layer-action="([^"]+)"\]$/.exec(selector);
    if (action) return this.dataset.layerAction === action[1];
    return selector.startsWith(".") ? this.classList.contains(selector.slice(1)) : this.tagName === selector.toUpperCase();
  }

  /** @param {string} selector Layer action, tag or class. @return {FakeLayerStackElement|null} Nearest matching ancestor or self. */
  closest(selector) {
    for (let current = this; current; current = current.parentElement) if (current.matches(selector)) return current;
    return null;
  }

  /** @param {string} selector Supported selector list. @return {FakeLayerStackElement[]} Matching descendants in document order. */
  querySelectorAll(selector) {
    const choices = selector.split(",").map(value => value.trim());
    const matches = [];
    for (const child of this.children) {
      if (!(child instanceof FakeLayerStackElement)) continue;
      if (choices.some(choice => child.matches(choice))) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }

  /** @param {string} selector Layer action, tag or class. @return {FakeLayerStackElement|null} First matching descendant. */
  querySelector(selector) {
    if (selector === ".layer-position select") return this.querySelector(".layer-position")?.querySelector("select") ?? null;
    return this.querySelectorAll(selector)[0] ?? null;
  }

  /** @param {ScrollIntoViewOptions} options Scrolling policy requested by a row reveal. @return {void} */
  scrollIntoView(options) { this.scrollOptions = options; }

  /** @param {Keyframe[]} frames Highlight animation frames. @return {void} */
  animate(frames) { this.highlight = frames; }

  /** Number of child elements, as exposed by the browser DOM. @return {number} Child count. */
  get childElementCount() { return this.children.length; }

  /** Space-separated CSS classes, kept in sync with classList. */
  get className() {
    return [...this._classNames].join(" ");
  }

  set className(value) {
    this._classNames = new Set(value.split(/\s+/).filter(Boolean));
  }

  /**
   * Append child nodes.
   *
   * @param {...FakeLayerStackElement} children Child nodes.
   * @return {void}
   */
  append(...children) {
    for (const value of children) {
      const child = typeof value === "string" ? this.ownerDocument.createTextNode(value) : value;
      this.children.push(child);
      child.parentElement = this;
    }
  }

  /** Insert child nodes before existing children.
   * @param {...FakeLayerStackElement} children Child nodes.
   * @return {void}
   */
  prepend(...children) {
    this.children.unshift(...children);
    for (const child of children) child.parentElement = this;
  }

  /**
   * Replace all child nodes.
   *
   * @param {...FakeLayerStackElement} children Replacement nodes.
   * @return {void}
   */
  replaceChildren(...children) {
    for (const child of this.children) child.parentElement = null;
    this.children = children;
    for (const child of children) child.parentElement = this;
  }

  /** Detach this element from its parent. @return {void} */
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }

  /**
   * Move or append a child as the browser does, without cloning its controls.
   * @param {FakeLayerStackElement} child Element to insert.
   * @param {FakeLayerStackElement|null} reference Following sibling, or null to append.
   * @return {void}
   */
  insertBefore(child, reference) {
    child.remove();
    const index = reference === null ? this.children.length : this.children.indexOf(reference);
    this.children.splice(index, 0, child);
    child.parentElement = this;
  }

  /**
   * Store one element attribute.
   *
   * @param {string} name Attribute name.
   * @param {string} value Attribute value.
   * @return {void}
   */
  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  /**
   * Return one element attribute.
   *
   * @param {string} name Attribute name.
   * @return {string|null} Attribute value or null.
   */
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  /** @param {string} name Attribute to remove. @return {void} */
  removeAttribute(name) { this.attributes.delete(name); }

  /** Display this native popover without moving focus. @return {void} */
  showPopover() { this.popoverOpen = true; }

  /** Hide this native popover without moving focus. @return {void} */
  hidePopover() { this.popoverOpen = false; }

  /** Deliver the submit event requested by the layer name field. @return {void} */
  requestSubmit() { this.dispatchEvent(new Event("submit", {cancelable: true})); }

  /**
   * Give this control fake document focus and record its scrolling policy.
   * @param {{preventScroll?:boolean}} [options] Browser focus options.
   * @return {void}
   */
  focus(options = {}) {
    this.ownerDocument.activeElement = this;
    this.lastFocusOptions = options;
  }

  /** Capture subsequent synthetic pointer events. */
  setPointerCapture(pointerId) {
    this.capturedPointerId = pointerId;
  }

  /** Release one synthetic pointer capture. */
  releasePointerCapture(pointerId) {
    if (this.capturedPointerId === pointerId) this.capturedPointerId = null;
  }

  /** Return deterministic vertical geometry for pointer sorting tests. */
  getBoundingClientRect() {
    const isRow = this.tagName === "LI";
    const top = isRow ? Number(this.dataset.layerIndex) * 52 : 0;
    const height = isRow ? 48 : 156;
    return { top, bottom: top + height, height, left: 12, right: 132, width: 120 };
  }
}

/** Minimal text node used for visible label suffixes. */
class FakeTextNode {
  /** @param {string} text Text node content. */
  constructor(text) {
    this.textContent = text;
  }

  /** @param {object} node Possible descendant. @return {boolean} Whether this is the same text node. */
  contains(node) { return node === this; }
}

/** Fixed layer-stack markup plus an element factory. */
class FakeLayerStackDocument extends EventTarget {
  /** Create the required semantic layer-stack markup. */
  constructor() {
    super();
    this.activeElement = null;
    this.defaultView = Object.assign(new EventTarget(), {innerWidth: 1024, innerHeight: 768, matchMedia: () => ({matches: false})});
    this.layerScrollContainer = new FakeLayerStackElement("div", this);
    this.elements = new Map([
      ["#raster-layer-stack", new FakeLayerStackElement("div", this)],
      ["#raster-layer-list", new FakeLayerStackElement("ol", this)],
      ["#raster-layer-stack-status", new FakeLayerStackElement("p", this)],
      ["#map-layer-counts", new FakeLayerStackElement("span", this)],
      ["#folded-layer-count", new FakeLayerStackElement("span", this)],
      ["#toggle-layer-details", new FakeLayerStackElement("button", this)],
      ["#current-layer-legend", new FakeLayerStackElement("section", this)],
      ["#current-layer-title", new FakeLayerStackElement("strong", this)],
      ["#expand-layer-keys", new FakeLayerStackElement("button", this)],
      ["#current-layer-style", new FakeLayerStackElement("button", this)],
      ["#current-layer-opacity", new FakeLayerStackElement("input", this)],
      ["#current-layer-percent", new FakeLayerStackElement("output", this)],
      ["#toggle-catalog-workspace", new FakeLayerStackElement("button", this)],
      ["#map-layers-show-all", new FakeLayerStackElement("button", this)],
      ["#map-layers-hide-all", new FakeLayerStackElement("button", this)],
      ["#map-layers-remove", new FakeLayerStackElement("button", this)],
      ["#find-map-layer", new FakeLayerStackElement("input", this)],
      ["#visible-layers-only", new FakeLayerStackElement("button", this)],
      ["#map-menu-show-all", new FakeLayerStackElement("button", this)],
      ["#map-menu-hide-all", new FakeLayerStackElement("button", this)],
      ["#map-layers-sort", new FakeLayerStackElement("button", this)],
      ["#map-layer-sort-choices", new FakeLayerStackElement("fieldset", this)],
      ["#map-layer-visible-count", new FakeLayerStackElement("span", this)],
      ["#map-layer-actions-menu", new FakeLayerStackElement("div", this)],
      ["#map-filter-indicators", new FakeLayerStackElement("div", this)],
    ]);
    for (const order of ["name-ascending", "name-descending", "visible-first", "layer-type"]) {
      const choice = new FakeLayerStackElement("button", this);
      choice.value = order;
      this.elements.get("#map-layer-sort-choices").append(choice);
    }
    const dataRemoval = new FakeLayerStackElement("div", this);
    const status = new FakeLayerStackElement("span", this);
    status.setAttribute("role", "status");
    dataRemoval.append(status, new FakeLayerStackElement("button", this));
    dataRemoval.hidden = true;
    this.elements.set("#data-removal", dataRemoval);
    this.elements.get("#raster-layer-stack").parentElement =
      this.layerScrollContainer;
    this.elements.get("#raster-layer-stack").hidden = true;
  }

  /**
   * Resolve one required fixed element.
   *
   * @param {string} selector Element ID selector.
   * @return {FakeLayerStackElement|null} Registered element or null.
   */
  querySelector(selector) {
    return this.elements.get(selector) ?? null;
  }

  /**
   * Create one fake HTML element.
   *
   * @param {string} tagName HTML tag name.
   * @return {FakeLayerStackElement} New fake element.
   */
  createElement(tagName) {
    return new FakeLayerStackElement(tagName, this);
  }

  /** @param {string} _namespace SVG namespace. @param {string} tagName Element tag. @return {FakeLayerStackElement} Test SVG element. */
  createElementNS(_namespace, tagName) { return this.createElement(tagName); }

  /**
   * Create one fake text node.
   *
   * @param {string} text Node content.
   * @return {FakeTextNode} New fake text node.
   */
  createTextNode(text) {
    return new FakeTextNode(text);
  }
}

/**
 * Return every descendant with one CSS class.
 *
 * @param {FakeLayerStackElement} element Search root.
 * @param {string} className CSS class.
 * @return {FakeLayerStackElement[]} Matching descendants.
 */
function elementsByClass(element, className) {
  const matches = [];
  for (const child of element.children) {
    if (child instanceof FakeLayerStackElement) {
      if (child.classList.contains(className)) {
        matches.push(child);
      }
      matches.push(...elementsByClass(child, className));
    }
  }
  return matches;
}

/**
 * Read text split across native title labels and the attached rename control.
 * @param {FakeLayerStackElement} element Test subtree.
 * @return {string} Combined literal text in DOM order.
 */
function subtreeText(element) {
  return element.textContent + element.children.map(subtreeText).join("");
}

/**
 * Find one row control by its stable action identity.
 *
 * @param {FakeLayerStackElement} row Rendered layer row.
 * @param {string} action Layer action.
 * @return {FakeLayerStackElement} Matching control.
 */
function actionControl(row, action) {
  const controls = [];
  const visit = (element) => {
    for (const child of element.children) {
      if (child instanceof FakeLayerStackElement) {
        if (child.dataset.layerAction === action) {
          controls.push(child);
        }
        visit(child);
      }
    }
  };
  visit(row);
  assert.equal(controls.length, 1, `expected one ${action} control`);
  return controls[0];
}

/** Find the explanation connected to a row action by its accessible description.
 * @param {FakeLayerStackElement} row Rendered layer row.
 * @param {string} action Stable action identity.
 * @return {FakeLayerStackElement} Tooltip describing that action.
 */
function actionTooltip(row, action) {
  const description = actionControl(row, action).getAttribute("aria-describedby");
  const matches = elementsByClass(row, "map-layer-action-tooltip").filter(tooltip => tooltip.id === description);
  assert.equal(matches.length, 1, `expected one tooltip for ${action}`);
  return matches[0];
}

/**
 * Create a cancelable synthetic event with read-only interaction fields.
 *
 * @param {string} type Event type.
 * @param {Object} fields Pointer or keyboard fields.
 * @return {Event} Synthetic interaction event.
 */
function interactionEvent(type, fields) {
  const event = new Event(type, { cancelable: true });
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(event, name, { value });
  }
  return event;
}

/**
 * Build the neutral gradient-legend contract emitted by a layer owner.
 *
 * @param {Object} style Test ramp with numeric stops and CSS colors.
 * @return {{kind:"gradient",gradient:string,description:string,labels:number[]}}
 * Presentation-only legend consumed by the map-layer view.
 */
function gradientLegend(style) {
  const midpointPosition =
    ((style.midpoint - style.minimum) /
      (style.maximum - style.minimum)) * 100;
  return {
    kind: "gradient",
    gradient: `linear-gradient(90deg, ${style.minimumColor} 0%, ` +
      `${style.midpointColor} ${midpointPosition}%, ` +
      `${style.maximumColor} 100%)`,
    description:
      `Color ramp: ${style.minimum} at ${style.minimumColor}, ` +
      `${style.midpoint} at ${style.midpointColor}, and ` +
      `${style.maximum} at ${style.maximumColor}.`,
    labels: [style.minimum, style.midpoint, style.maximum],
  };
}

test("inspection follows one hidden copy through reorder without changing the current layer or removal selection", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const subjects = [];
  view.bind({
    onInfo: layer => {
      subjects.push(layer.key);
      view.setInspectedLayer(layer.key);
    },
    onRemoveLayers: () => assert.fail("inspection removed layers"),
  });
  const copies = ["a", "b"].map(key => ({...LAYERS[0], key, visible: key === "a"}));
  view.render(copies, null);
  actionControl(view.list.children[0], "name").dispatchEvent(new Event("click"));
  view.setInspectedLayer("b");
  const inspected = () => view.list.children.filter(row => row.classList.contains("is-inspected"));
  assert.deepEqual(inspected(), [view.list.children[1]]);
  view.render([{...copies[1], label: "Renamed"}, copies[0]], null);
  assert.deepEqual(inspected(), [view.list.children[0]]);
  assert.equal(inspected()[0].getAttribute("aria-description"), "Showing layer details");
  assert.equal(actionControl(view.list.children[1], "name").getAttribute("aria-current"), "true");
  assert.equal(actionControl(view.list.children[0], "name").getAttribute("aria-pressed"), "false");
  const current = actionControl(view.list.children[1], "name");
  current.dispatchEvent(new Event("click"));
  assert.deepEqual(subjects, ["a"], "activating the current name replaces another copy's details");
  assert.deepEqual(inspected(), [view.list.children[1]]);
  current.dispatchEvent(interactionEvent("keydown", {key: "ArrowUp"}));
  assert.deepEqual(subjects, ["a", "b"]);
  assert.deepEqual(inspected(), [view.list.children[0]]);
  assert.equal(doc.activeElement, actionControl(view.list.children[0], "name"));
  view.setInspectedLayer(null);
  assert.deepEqual(inspected(), []);
  current.dispatchEvent(new Event("click"));
  assert.deepEqual(subjects, ["a", "b"], "ordinary navigation leaves closed or suspended details alone");
});

test("header details follows raster and vector names, leaving visibility and removal gestures independent", () => {
  const doc = new FakeLayerStackDocument(), visits = [];
  const toggle = doc.querySelector("#toggle-layer-details");
  const view = new MapLayerStackView(doc, {
    onCloseLayerDetails: () => view.setInspectedLayer(null),
  });
  view.bind({
    onInfo: (layer, focus) => {
      visits.push([layer.key, focus]);
      view.setInspectedLayer(layer.key);
    },
    onVisibility: () => {},
  });
  view.render([], null);
  assert.equal(toggle.disabled, true);
  const raster = {...LAYERS[0], datasetKind: "raster"};
  const vector = {...LAYERS[1], datasetKind: "vector", visible: false};
  view.render([raster, vector], raster.key);
  const [a, b] = view.list.children.map(row => actionControl(row, "name"));
  assert.equal(toggle.disabled, false);
  toggle.dispatchEvent(new Event("click"));
  assert.equal(visits[0][0], raster.key);
  assert.equal(visits[0][1].opener(), toggle);
  assert.equal(visits[0][1].keepFocus, true);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(doc.activeElement, a);
  assert.equal(a.getAttribute("aria-pressed"), "false", "opening details alone selects nothing for removal");
  b.dispatchEvent(interactionEvent("click", {ctrlKey: true}));
  a.dispatchEvent(interactionEvent("keydown", {key: "ArrowDown", shiftKey: true}));
  actionControl(view.list.children[1], "visibility").dispatchEvent(new Event("change"));
  assert.equal(visits.length, 1);
  a.dispatchEvent(interactionEvent("keydown", {key: "ArrowDown"}));
  const [key, focus] = visits.at(-1);
  assert.equal(key, vector.key);
  assert.equal(focus.opener(), b);
  assert.equal(focus.keepFocus, true);
  assert.equal(doc.activeElement, b);
  assert.equal(vector.visible, false);
  b.dispatchEvent(new Event("click"));
  assert.equal(visits.length, 2, "the same copy keeps its reading position");
  view.render([raster, vector], raster.key);
  assert.equal(focus.opener(), actionControl(view.list.children[1], "name"), "Back finds the rebuilt name");
  toggle.dispatchEvent(new Event("click"));
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  actionControl(view.list.children[0], "name").dispatchEvent(new Event("click"));
  assert.equal(visits.length, 2);
  view.render([], null);
  assert.equal(toggle.disabled, true);
});

test("range, toggle and Delete target listed copies without following focus into another histogram", () => {
  const doc = new FakeLayerStackDocument(), subjects = [], batches = [], singles = [];
  const view = new MapLayerStackView(doc, {onCurrentLayerChange: layer => subjects.push(layer.key)});
  view.bind({onRemove: key => singles.push(key), onRemoveLayers: keys => batches.push(keys)});
  const layers = ["a", "b", "c", "d", "e"].map(key => ({...LAYERS[0], key, label: key, visible: key !== "c"}));
  view.render(layers, null);
  const [a,b,c,d,e] = view.list.children.map(row => actionControl(row, "name"));
  const footer = doc.querySelector("#map-layers-remove");
  const multiple = "has-multiple-selected-layers";
  assert.equal(view.list.classList.contains(multiple), false);
  a.dispatchEvent(new Event("click"));
  assert.equal(view.list.classList.contains(multiple), false);
  assert.equal(a.getAttribute("aria-pressed"), "true");
  assert.equal(footer.textContent, "Remove 1");
  b.dispatchEvent(interactionEvent("click", {ctrlKey: true}));
  assert.equal(view.list.classList.contains(multiple), true);
  assert.equal(footer.textContent, "Remove 2");
  d.dispatchEvent(interactionEvent("click", {shiftKey: true}));
  assert.equal(view.list.classList.contains(multiple), true);
  assert.deepEqual(subjects, ["a"]);
  assert.equal(doc.activeElement, d);
  assert.equal(a.getAttribute("aria-current"), "true");
  assert.deepEqual([a,b,c,d,e].map(name => name.getAttribute("aria-pressed")), ["false","true","true","true","false"]);
  assert.equal(footer.textContent, "Remove 3");
  e.dispatchEvent(interactionEvent("click", {metaKey: true, shiftKey: true}));
  actionControl(view.list.children[2], "menu-remove").dispatchEvent(new Event("click"));
  assert.deepEqual(singles, ["c"]);
  doc.querySelector("#visible-layers-only").dispatchEvent(new Event("click"));
  footer.dispatchEvent(new Event("click"));
  assert.deepEqual(batches, [["b","d","e"]]);
  doc.querySelector("#visible-layers-only").dispatchEvent(new Event("click"));
  for (const fields of [{repeat:true}, {isComposing:true}, {ctrlKey:true}, {shiftKey:true}]) {
    e.dispatchEvent(interactionEvent("keydown", {key:"Delete", ...fields}));
  }
  e.dispatchEvent(interactionEvent("keydown", {key:"Delete"}));
  assert.deepEqual(batches, [["b","d","e"], ["b","d","e"]]);
  e.dispatchEvent(interactionEvent("keydown", {key:"Escape"}));
  assert.equal(view.list.classList.contains(multiple), false);
  e.dispatchEvent(interactionEvent("keydown", {key:"Delete"}));
  assert.equal(footer.disabled, true);
  assert.equal(batches.length, 2);
  assert.deepEqual(subjects, ["a"]);

  a.dispatchEvent(new Event("click"));
  b.dispatchEvent(interactionEvent("click", {ctrlKey: true}));
  const search = doc.querySelector("#find-map-layer");
  search.value = "b";
  search.dispatchEvent(new Event("input"));
  assert.equal(view.list.classList.contains(multiple), false);
  assert.equal(footer.getAttribute("aria-label"), "Remove 1 selected layer from map");
  search.value = "";
  search.dispatchEvent(new Event("input"));
  assert.equal(view.list.classList.contains(multiple), false);
  assert.equal(a.getAttribute("aria-pressed"), "false");
  assert.equal(b.getAttribute("aria-current"), "false");
  assert.equal(b.getAttribute("aria-pressed"), "true");
  assert.equal(view.list.children[1].classList.contains("is-selected"), true);
});

test("Shift arrows skip filtered rows, preserve anchor across redraw and respect explicit deselection", () => {
  const doc = new FakeLayerStackDocument(), subjects = [], removed = [];
  const view = new MapLayerStackView(doc, {onCurrentLayerChange: layer => subjects.push(layer.key)});
  view.bind({onRemove: key => removed.push(key)});
  const layers = ["rain A","snow","rain B"].map(key => ({...LAYERS[0], key, label: key}));
  view.render(layers, null);
  actionControl(view.list.children[0], "name").dispatchEvent(new Event("click"));
  const search = doc.querySelector("#find-map-layer");
  search.value = "rain";
  search.dispatchEvent(new Event("input"));
  view.render(layers, null);
  const [a,b,c] = view.list.children.map(row => actionControl(row, "name"));
  a.dispatchEvent(interactionEvent("keydown", {key:"ArrowDown", shiftKey:true}));
  assert.equal(doc.activeElement, c);
  assert.deepEqual(subjects, ["rain A"]);
  assert.equal(b.getAttribute("aria-pressed"), "false");
  assert.equal(view.list.classList.contains("has-multiple-selected-layers"), true);
  c.dispatchEvent(interactionEvent("keydown", {key:" ", ctrlKey:true}));
  assert.equal(view.list.classList.contains("has-multiple-selected-layers"), false);
  c.dispatchEvent(interactionEvent("keydown", {key:"Delete"}));
  assert.deepEqual(removed, []);
  a.focus();
  a.dispatchEvent(interactionEvent("keydown", {key:"Delete"}));
  assert.deepEqual(removed, ["rain A"]);
  a.dispatchEvent(interactionEvent("keydown", {key:"ArrowDown"}));
  assert.deepEqual(subjects, ["rain A","rain B"]);
  view.render(layers.slice(0,2), "snow");
  assert.equal(actionControl(view.list.children[0], "name").getAttribute("aria-current"), "true");
});

test("a protected drawing blocks the entire selection and retains the individual owner decision", () => {
  const doc = new FakeLayerStackDocument(), calls = [];
  const view = new MapLayerStackView(doc);
  view.bind({onRemoveLayers: keys => calls.push(keys), onRemove: key => calls.push(key)});
  const drawing = {...LAYERS[1], label:"Wetlands", datasetKind:"annotation",
    requestRemoval: () => calls.push("download"), canRemoveTogether: () => false};
  view.render([LAYERS[0],drawing], null);
  const [rasterRow,drawingRow] = view.list.children;
  actionControl(rasterRow, "name").dispatchEvent(new Event("click"));
  actionControl(drawingRow, "name").dispatchEvent(interactionEvent("click", {ctrlKey:true}));
  doc.querySelector("#map-layers-remove").dispatchEvent(new Event("click"));
  assert.deepEqual(calls, []);
  assert.match(doc.querySelector("#raster-layer-stack-status").textContent, /Wetlands individually/);
  assert.equal(doc.querySelector("#map-layers-remove").textContent, "Remove 2");
  actionControl(drawingRow, "menu-remove").dispatchEvent(new Event("click"));
  assert.deepEqual(calls, ["download"]);
});

test("both removal buttons wait for the layer owner’s decision", () => {
  const view = new MapLayerStackView(new FakeLayerStackDocument());
  const requests = [], removals = [];
  view.bind({onRemove: key => removals.push(key)});
  view.render([{...LAYERS[0], requestRemoval: remove => requests.push(remove)}], null);
  for (const action of ["remove", "menu-remove"]) {
    actionControl(view.list.children[0], action).dispatchEvent(new Event("click"));
  }
  assert.deepEqual(removals, []);
  assert.equal(requests.length, 2);
  requests[1]();
  assert.deepEqual(removals, [LAYERS[0].key]);
});

test("shared viewer omits removal but retains included-layer interaction tools", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext, { allowRemoval: false });
  const calls = [];
  view.bind({ onStyle: key => calls.push(key), onAllVisibility: visible => calls.push(visible) });
  view.render(LAYERS.map(layer => ({...layer, canAddView: true})), LAYERS[0].key);
  const list = documentContext.querySelector("#raster-layer-list");
  assert.equal(documentContext.querySelector("#map-layers-remove").hidden, true);
  assert.equal(list.classList.contains("has-multiple-selected-layers"), false);
  const name = actionControl(list.children[0], "name");
  name.dispatchEvent(new Event("click"));
  name.dispatchEvent(interactionEvent("keydown", {key:"Delete"}));
  assert.equal(name.getAttribute("aria-pressed"), null);
  for (const action of ["remove", "menu-remove"]) {
    assert.equal(list.querySelector(`[data-layer-action="${action}"]`), null);
  }
  assert.throws(() => actionControl(list, "add-view"), /expected one add-view/);
  actionControl(list.children[0], "style").dispatchEvent(new Event("click"));
  for (const action of ["info", "zoom", "visibility", "copy-style"]) {
    actionControl(list.children[0], action);
  }
  documentContext.querySelector("#map-layers-hide-all").dispatchEvent(new Event("click"));
  assert.deepEqual(calls, [LAYERS[0].key, false]);
  view.render(LAYERS.map(layer => ({ ...layer, styleEditingEnabled: false })), LAYERS[0].key);
  for (const action of ["style", "copy-style"]) {
    assert.throws(() => actionControl(list.children[0], action), /expected one/);
  }
  for (const action of ["visibility", "zoom", "legend"]) actionControl(list.children[0], action);
  view.showRemovals([{ snapshot: LAYERS[0], cardIndex: 0, error: null }], null);
  assert.equal(elementsByClass(list, "map-layer-removal").length, 0);
});

test("duplication names the data type and disables only its pending addition", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc), added = [];
  view.bind({onAddView: key => added.push(key)});
  const layers = [{...LAYERS[0], canAddView: true}, {...LAYERS[1], canAddView: false}];
  view.render(layers, layers[0].key);
  const list = doc.querySelector("#raster-layer-list");
  const button = actionControl(list.children[0], "add-view");
  assert.equal(button.textContent, "Duplicate layer");
  assert.ok(button.getAttribute("aria-label").includes(layers[0].label));
  button.dispatchEvent(new Event("click"));
  assert.deepEqual(added, [layers[0].key]);
  assert.throws(() => actionControl(list.children[1], "add-view"), /expected one add-view/);
  view.render([{...layers[0], addingView: true}], layers[0].key);
  assert.equal(actionControl(list.children[0], "add-view").disabled, true);
  assert.equal(actionControl(list.children[0], "add-view").textContent, "Duplicating…");
});

test("vector calculators stay visible beside duplication and Catalog actions do not calculate", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc), opened = [];
  view.bind({onCalculateFields: key => opened.push(key)});
  const layer = {...LAYERS[0], datasetKind: "vector", isCustom: true, canCalculateFields: true, canAddView: true};
  view.render([layer], layer.key);
  const row = doc.querySelector("#raster-layer-list").children[0];
  assert.match(actionControl(row, "details").getAttribute("aria-label"), /^More actions for /);
  const calculator = actionControl(row, "field-calculator");
  assert.equal(calculator.textContent, "Field calculator");
  assert.equal(calculator.getAttribute("aria-disabled"), "false");
  assert.equal(elementsByClass(row, "map-layer-details")[0].contains(calculator), true);
  actionControl(row, "details").dispatchEvent(new Event("click"));
  assert.equal(actionControl(row, "add-view").textContent, "Duplicate layer");
  assert.ok(calculator.getAttribute("aria-label").includes(layer.label));
  calculator.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [layer.key]);
  view.render([{...layer, isCustom: false}], layer.key);
  const catalogCalculator = actionControl(doc.querySelector("#raster-layer-list").children[0], "field-calculator");
  assert.equal(catalogCalculator.disabled, false);
  assert.equal(catalogCalculator.getAttribute("aria-disabled"), "true");
  catalogCalculator.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [layer.key]);
  const tooltip = actionTooltip(view.list.children[0], "field-calculator");
  assert.equal(tooltip.textContent, "Duplicate this layer to calculate fields.");
  assert.equal(tooltip.popoverOpen, true);
  view.render([{...layer, datasetKind: "raster"}], layer.key);
  assert.throws(() => actionControl(doc.querySelector("#raster-layer-list").children[0], "field-calculator"));
  const sharedView = new MapLayerStackView(new FakeLayerStackDocument(), {allowRemoval: false});
  sharedView.render([layer], layer.key);
  assert.throws(() => actionControl(sharedView.list.children[0], "field-calculator"));
});

test("Edit geometry opens only on an eligible vector copy in an editable map", () => {
  const view = new MapLayerStackView(new FakeLayerStackDocument());
  const opened = [];
  view.bind({onEditGeometry: key => opened.push(key)});
  const copy = {...LAYERS[0], datasetKind: "vector", isCustom: true, canEditGeometry: true};
  const original = {...LAYERS[1], datasetKind: "vector", isCustom: false};
  view.render([copy, original], copy.key);
  const control = actionControl(view.list.children[0], "edit-geometry");
  assert.equal(control.textContent, "Edit geometry");
  assert.match(control.getAttribute("aria-label"), /Edit geometry/);
  control.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [copy.key]);
  assert.throws(() => actionControl(view.list.children[1], "edit-geometry"), /expected one edit-geometry/);
  const sharedView = new MapLayerStackView(new FakeLayerStackDocument(), {allowRemoval: false});
  sharedView.render([copy], copy.key);
  assert.throws(() => actionControl(sharedView.list.children[0], "edit-geometry"), /expected one edit-geometry/);
});

test("calculator help debounces hover but opens immediately for focus and touch", t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layer = {...LAYERS[0], datasetKind: "vector", canCalculateFields: true};
  view.render([layer], layer.key);
  const calculator = actionControl(view.list.children[0], "field-calculator");
  const tooltip = actionTooltip(view.list.children[0], "field-calculator");
  calculator.dispatchEvent(new Event("pointerenter"));
  t.mock.timers.tick(99);
  assert.equal(tooltip.hidden, true);
  t.mock.timers.tick(1);
  assert.equal(tooltip.hidden, false);
  assert.equal(calculator.getAttribute("aria-describedby"), tooltip.id);
  calculator.dispatchEvent(new Event("pointerleave"));
  t.mock.timers.tick(80);
  assert.equal(tooltip.popoverOpen, false);
  calculator.focus();
  calculator.dispatchEvent(new Event("focus"));
  assert.equal(tooltip.hidden, false);
  let workspaceEscapes = 0;
  doc.addEventListener("keydown", () => workspaceEscapes++);
  const escape = interactionEvent("keydown", {key: "Escape"});
  doc.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(workspaceEscapes, 0, "dismissing help must not also collapse Map layers");
  assert.equal(tooltip.hidden, true);
  assert.equal(calculator.getAttribute("aria-describedby"), tooltip.id);
  const secondEscape = interactionEvent("keydown", {key: "Escape"});
  doc.dispatchEvent(secondEscape);
  assert.equal(secondEscape.defaultPrevented, false, "with no help open, Escape belongs to the workspace");
  assert.equal(workspaceEscapes, 1);
  calculator.dispatchEvent(interactionEvent("pointerdown", {pointerType: "touch"}));
  assert.equal(tooltip.hidden, false);
  calculator.dispatchEvent(new Event("blur"));
  assert.equal(tooltip.hidden, true);
});

test("calculator help cancels when hover ends, rows refresh, geometry changes or the view unbinds", t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layer = {...LAYERS[0], datasetKind: "vector", canCalculateFields: true};
  view.render([layer], layer.key);
  let tooltip = actionTooltip(view.list.children[0], "field-calculator");
  let calculator = actionControl(view.list.children[0], "field-calculator");
  calculator.dispatchEvent(new Event("pointerenter"));
  calculator.dispatchEvent(new Event("pointerleave"));
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, true);
  calculator.dispatchEvent(new Event("pointerenter"));
  view.render([layer], layer.key);
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, true);
  calculator = actionControl(view.list.children[0], "field-calculator");
  tooltip = actionTooltip(view.list.children[0], "field-calculator");
  calculator.dispatchEvent(new Event("focus"));
  doc.dispatchEvent(new Event("scroll"));
  assert.equal(tooltip.popoverOpen, false);
  calculator.dispatchEvent(new Event("focus"));
  doc.defaultView.dispatchEvent(new Event("resize"));
  assert.equal(tooltip.popoverOpen, false);
  calculator.dispatchEvent(new Event("pointerenter"));
  view.unbind();
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, true);
});

test("calculator and clipboard explanations share focus, dismissal and viewport ownership", t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layer = {...LAYERS[0], datasetKind: "vector", canCalculateFields: true,
    styleClipboard: {...LAYERS[0].styleClipboard, canCopy: true}};
  view.render([layer], layer.key);
  const row = view.list.children[0];
  const copy = actionControl(row, "copy-style"), calculator = actionControl(row, "field-calculator");
  const copyHelp = actionTooltip(row, "copy-style"), calculatorHelp = actionTooltip(row, "field-calculator");
  copy.focus();
  copy.dispatchEvent(new Event("focus"));
  assert.equal(copyHelp.hidden, false);
  calculator.focus();
  copy.dispatchEvent(new Event("blur"));
  calculator.dispatchEvent(new Event("focus"));
  calculator.dispatchEvent(new Event("pointerenter"));
  calculator.dispatchEvent(new Event("pointerleave"));
  t.mock.timers.tick(100);
  assert.equal(copyHelp.hidden, true);
  assert.equal(calculatorHelp.hidden, false, "pointer crossing retains the focused calculator explanation");
  assert.equal(elementsByClass(row, "map-layer-action-tooltip").filter(tooltip => !tooltip.hidden).length, 1);
  doc.defaultView.dispatchEvent(new Event("resize"));
  assert.equal(calculatorHelp.hidden, true);
  doc.querySelector("#map-layers-show-all").focus();
  calculator.dispatchEvent(new Event("blur"));
  calculator.dispatchEvent(new Event("pointerenter"));
  t.mock.timers.tick(90);
  copy.dispatchEvent(new Event("pointerenter"));
  t.mock.timers.tick(80);
  assert.equal(calculatorHelp.hidden, true, "a clipboard hover cancels the calculator's pending explanation");
  assert.equal(copyHelp.hidden, false);
  view.unbind();
  t.mock.timers.tick(100);
  assert.equal(copyHelp.hidden, true);
  assert.equal(calculatorHelp.hidden, true);
});

test("Catalog and Custom rows share one unchanged order and use explicit layer meaning", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layers = [
    { ...LAYERS[0], key: "catalog-shaped-key", isCustom: true, canAddView: true, sourceName: "temperature.tif" },
    { ...LAYERS[1], key: "local:view:restored-catalog", isCustom: false, canAddView: true },
    { ...LAYERS[0], key: "second-custom", isCustom: true, canAddView: true },
  ];
  const added = [];
  view.bind({ onAddView: key => added.push(key) });
  view.render(layers, layers[0].key);
  const rows = doc.querySelector("#raster-layer-list").children;
  assert.deepEqual(rows.map(row => row.dataset.layerKey), layers.map(layer => layer.key));
  assert.deepEqual(rows.map(row => row.querySelector(".map-layer-source").textContent),
    ["Copied from catalog", "From catalog", "Copied from catalog"]);
  assert.deepEqual(rows.map(row => actionControl(row, "visibility").getAttribute("aria-description")),
    ["Raster · Copied from catalog", "Raster · From catalog", "Raster · Copied from catalog"]);
  assert.deepEqual(rows.map(row => actionControl(row, "add-view").textContent),
    ["Duplicate layer", "Duplicate layer", "Duplicate layer"]);
  actionControl(rows[0], "add-view").dispatchEvent(new Event("click"));
  assert.deepEqual(added, [layers[0].key]);
  assert.match(actionControl(rows[0], "add-view").getAttribute("aria-label"), /^Duplicate /);
  const details = elementsByClass(rows[0], "map-layer-details")[0];
  assert.equal(details.hidden, true);
  assert.doesNotMatch(subtreeText(details), /Based on: temperature\.tif/);
});

test("visitor change labels follow layer keys through reorder, lasso and reset", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const list = doc.querySelector("#raster-layer-list");
  const [added, published] = LAYERS;
  view.render([added, published], null);
  view.setVisitorChanges([added.key, null], [published.key]);
  assert.deepEqual(elementsByClass(list, "visitor-layer-change").map(subtreeText),
    ["Added by you", "Style changed"]);
  view.render([published, added], null);
  assert.deepEqual(elementsByClass(list, "visitor-layer-change").map(subtreeText),
    ["Style changed", "Added by you"]);
  view.setLassoTarget(added.key, new Map([[added.key, "2 points selected"]]));
  view.setVisitorChanges([added.key], []);
  assert.equal(elementsByClass(list, "map-layer-kind")[1].textContent, "2 points selected");
  view.setLassoTarget(null, new Map());
  view.setVisitorChanges([], []);
  view.render([published], null);
  assert.deepEqual(elementsByClass(list, "visitor-layer-change"), []);
});

test("layer sources stay visible independently of names, view keys and map visibility", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layers = [
    {...LAYERS[0], key: "catalog-shaped-id", datasetKind: "vector", sourceOrigin: "upload", isCustom: true, label: "Renamed study sites"},
    {...LAYERS[1], key: "local:upload:misleading", datasetKind: "vector", sourceOrigin: "catalog", isCustom: true},
    {...LAYERS[0], key: "date", sourceOrigin: "privatePin", isCustom: true, typeLabel: "Saved · Private"},
    {...LAYERS[0], key: "published-date", sourceOrigin: "sharedPin", isCustom: true, typeLabel: "Raster"},
    {...LAYERS[0], key: "heat", sourceOrigin: "privatePin", isCustom: true, typeLabel: "Saved · Private"},
    {...LAYERS[2], key: "original", sourceOrigin: "catalog", isCustom: false},
    {...LAYERS[2], key: "result", sourceOrigin: "runArtifact", isCustom: true},
    {...LAYERS[0], key: "drawing", datasetKind: "annotation", item: null, typeLabel: "Drawing", collaborativeDrawing: false},
    {...LAYERS[0], key: "shared", datasetKind: "annotation", item: null, typeLabel: "Shared drawing", collaborativeDrawing: true},
  ];
  view.render(layers, null);
  const rows = doc.querySelector("#raster-layer-list").children;
  assert.deepEqual(rows.map(row => row.dataset.layerKey), layers.map(layer => layer.key));
  const sources = () => doc.querySelector("#raster-layer-list").children.map(
    row => row.querySelector(".map-layer-source")?.textContent);
  const expected = ["From user upload", "Copied from catalog", undefined, "From published map", undefined,
    "From catalog", "Result of a run", "User drawing", "Shared drawing"];
  assert.deepEqual(sources(), expected);
  for (const source of elementsByClass(doc.querySelector("#raster-layer-list"), "map-layer-source")) {
    assert.equal(source.tagName, "SPAN");
    assert.equal(source.querySelector("svg").getAttribute("aria-hidden"), "true");
  }
  assert.deepEqual(rows.map(row => row.querySelector(".map-layer-kind").textContent), [
    "Vector", "Vector", "Saved · Private", "Raster", "Saved · Private", "Raster", "Raster", "Polygons", "Polygons",
  ]);
  assert.equal(actionControl(rows[0], "visibility").getAttribute("aria-description"), "Vector · From user upload");
  assert.equal(actionControl(rows[2], "menu-remove").textContent, "Remove from map");
  assert.equal(actionControl(rows[2], "menu-remove").getAttribute("aria-description"), null);
  assert.equal(actionControl(rows[3], "menu-remove").getAttribute("aria-description"), null);
  assert.equal(actionControl(rows[3], "menu-remove").textContent, "Remove from map");
  assert.equal(actionControl(rows[4], "menu-remove").textContent, "Remove from map");
  const names = rows.map(row => actionControl(row, "name"));
  names[0].dispatchEvent(new Event("click"));
  names.at(-1).dispatchEvent(interactionEvent("click", {shiftKey: true}));
  view.render(layers.map(layer => ({...layer, visible: !layer.visible})), null);
  assert.deepEqual(sources(), expected);
  assert.equal(view.list.classList.contains("has-multiple-selected-layers"), true);
  for (const row of view.list.children) assert.equal(actionControl(row, "name").getAttribute("aria-pressed"), "true");
});

test("similar map layers keep their full names in rows, commands, search and the current key", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layers = LAYERS.map((layer, index) => ({...layer,
    label: `Projected return period of the historical ${index === 2 ? 30 : 10}-year river flood, 2071–2100 (${index === 0 ? "A" : "B"})`}));
  view.render(layers, layers[0].key);
  const rows = doc.querySelector("#raster-layer-list").children;
  assert.deepEqual(rows.map(row => actionControl(row, "name").textContent), layers.map(layer => layer.label));
  assert.equal(elementsByClass(view.list, "map-layer-context").length, 0);
  assert.equal(doc.querySelector("#current-layer-title").textContent, layers[0].label);
  assert.equal(actionControl(rows[1], "name").getAttribute("aria-label"), `Make ${layers[1].label} current`);
  actionControl(rows[1], "details").dispatchEvent(new Event("click"));
  const panel = elementsByClass(rows[1], "map-layer-details")[0];
  assert.equal(panel.popoverOpen, true);
  assert.equal(doc.activeElement?.dataset.layerAction, "info");
  assert.equal(actionControl(rows[0], "name").getAttribute("aria-current"), "true");
  panel.dispatchEvent(interactionEvent("keydown", {key: "Escape"}));
  assert.equal(panel.popoverOpen, false);
  assert.equal(doc.activeElement, actionControl(rows[1], "details"));
  actionControl(rows[0], "details").dispatchEvent(new Event("click"));
  actionControl(rows[0], "calculate").dispatchEvent(new Event("click"));
  assert.equal(elementsByClass(rows[0], "map-layer-details")[0].popoverOpen, false);
  const search = doc.querySelector("#find-map-layer");
  search.value = "10-year river flood, 2071–2100 (B)";
  search.dispatchEvent(new Event("input"));
  assert.deepEqual(rows.map(row => row.hidden), [true, false, true]);
  assert.equal(actionControl(rows[1], "name").textContent, layers[1].label);
  search.value = "";
  view.render(layers.map(layer => ({...layer, valueUnit: "yr", label: layer.label.replace("flood,", "flood (yr),")})), layers[0].key);
  assert.equal(doc.querySelector("#current-layer-title").textContent, layers[0].label.replace("flood,", "flood (yr),"));
  assert.equal(doc.querySelector("#current-layer-title").title, layers[0].label.replace("flood,", "flood (yr),"));
  const names = [
    "Global Hottest-Day Temperature — Projected SSP2-4.5 20-Year Average, 2081–2100 (CMIP6)",
    "Recovery after disturbance at active and passive sites — restoration",
    "North",
  ];
  view.render(layers.map((layer, index) => ({...layer, label: names[index]})), layers[0].key);
  assert.deepEqual(view.list.children.map(row => actionControl(row, "name").textContent), names);
  assert.equal(elementsByClass(view.list, "map-layer-context").length, 0);
  assert.equal(elementsByClass(view.list, "map-layer-group-name").length, 0);
});

test("full names stay on the card while More actions preserves disclosure and utility focus through refresh and reorder", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layers = LAYERS.map(layer => ({ ...layer, isCustom: false }));
  layers[0].label = "A long temperature dataset name with <literal> text and no abbreviation";
  view.render(layers, layers[0].key);
  const list = doc.querySelector("#raster-layer-list");
  let row = list.children[0];
  let trigger = actionControl(row, "details");
  let panel = elementsByClass(row, "map-layer-details")[0];
  assert.equal(trigger.getAttribute("aria-label"), `More actions for ${layers[0].label}`);
  assert.equal(panel.getAttribute("aria-label"), `More actions for ${layers[0].label}`);
  assert.equal(trigger.getAttribute("aria-controls"), panel.id);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  trigger.focus();
  trigger.dispatchEvent(new Event("click"));
  assert.equal(panel.hidden, false);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const name = elementsByClass(row, "raster-layer-name")[0];
  assert.equal(subtreeText(name), layers[0].label);
  assert.equal(name.tagName, "BUTTON");
  assert.equal(name.getAttribute("aria-label"), `Make ${layers[0].label} current`);
  actionControl(row, "zoom").focus();
  view.render([layers[1], layers[0], layers[2]], layers[0].key);
  row = list.children[1];
  panel = elementsByClass(row, "map-layer-details")[0];
  assert.equal(panel.hidden, false);
  assert.equal(actionControl(row, "details").getAttribute("aria-expanded"), "true");
  assert.equal(subtreeText(elementsByClass(row, "raster-layer-name")[0]), layers[0].label);
  assert.equal(doc.activeElement, actionControl(row, "zoom"));
  panel.dispatchEvent(interactionEvent("keydown", { key: "Escape" }));
  assert.equal(panel.hidden, true);
  assert.equal(doc.activeElement, actionControl(row, "details"));
  view.render([layers[1], layers[0], layers[2]], layers[0].key,
    { key: layers[0].key, action: "menu-rename" });
  row = list.children[1];
  assert.equal(elementsByClass(row, "map-layer-details")[0].hidden, false,
    "requesting a secondary action reveals it before moving focus");
  assert.equal(doc.activeElement, actionControl(row, "menu-rename"));
  view.render([layers[1], layers[2]], layers[1].key);
  doc.querySelector("#map-layers-show-all").focus();
  view.render(layers, layers[0].key);
  assert.equal(elementsByClass(list.children[0], "map-layer-details")[0].hidden, true,
    "removing a row clears its old disclosure state");
});

test("active filter strips show full layer names and status beside explicit editing actions", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const opened = [];
  view.bind({ onFilter: (key) => opened.push(key) });
  const layer = { ...LAYERS[0], canFilter: true, filterActive: true,
    label: "A long catchment layer name with <literal> text and no abbreviation",
    filterStatus: "5 of 100 features match" };
  view.render([layer], layer.key);
  const filter = actionControl(documentContext.querySelector("#raster-layer-list").children[0], "filter");
  assert.equal(filter.classList.contains("has-active-filter"), true);
  assert.match(filter.getAttribute("aria-label"), /^Filter .*edit active filter/);
  const slot = documentContext.querySelector("#map-filter-indicators");
  assert.equal(slot.hidden, false);
  assert.equal(slot.children.length, 1);
  const strip = slot.children[0];
  assert.equal(strip.tagName, "DIV");
  assert.equal(elementsByClass(strip, "map-filter-layer")[0].textContent, layer.label);
  assert.equal(elementsByClass(strip, "map-filter-summary")[0].textContent, layer.filterStatus);
  strip.dispatchEvent(new Event("click"));
  const edit = elementsByClass(strip, "map-filter-edit")[0];
  assert.equal(edit.textContent, "Edit filter");
  assert.equal(edit.getAttribute("aria-label"), `Edit filter for ${layer.label}`);
  assert.match(edit.title, /Counts cover the whole layer/);
  edit.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [layer.key]);
  view.render([{ ...layer, visible: false }], layer.key);
  assert.equal(slot.hidden, true);
  assert.equal(slot.children.length, 0);
});

test("filter count and error updates retain the persistent editing control and focus", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const opened = [];
  view.bind({ onFilter: key => opened.push(key) });
  let layer = { ...LAYERS[0], canFilter: true, filterActive: true,
    filterStatus: "Filter active · Counting…" };
  view.render([layer], layer.key);
  const slot = documentContext.querySelector("#map-filter-indicators");
  const strip = slot.children[0];
  const edit = elementsByClass(strip, "map-filter-edit")[0];
  edit.focus();
  for (const filterStatus of ["5 of 100 features match", "Filter active · Count unavailable",
    "Filter active · Count queue full; apply filter again to retry",
    "Filter active · Count wait expired; apply filter again to retry"]) {
    layer = {...layer, label: "Renamed catchments", filterStatus};
    view.render([layer], layer.key);
    assert.equal(slot.children[0], strip);
    assert.equal(elementsByClass(strip, "map-filter-edit")[0], edit);
    assert.equal(documentContext.activeElement, edit);
    assert.equal(elementsByClass(strip, "map-filter-summary")[0].textContent, filterStatus);
    assert.equal(edit.getAttribute("aria-label"), "Edit filter for Renamed catchments");
  }
  edit.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [layer.key]);
});

test("filter strips retain independent edit and zoom actions while layers reorder, hide or clear filters", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const opened = [], zoomed = [];
  view.bind({ onFilter: key => opened.push(key), onZoomFiltered: (key, report) => {
    zoomed.push(key);
    report("Finding filtered features…", () => report("Zoom cancelled.", null));
  } });
  const first = {...LAYERS[0], canFilter: true, filterActive: true, filterStatus: "1 of 100 features match"};
  const second = {...first, key: "second-filter", label: "Second catchment layer", filterStatus: "2 of 200 features match"};
  view.render([first, second], first.key);
  const slot = documentContext.querySelector("#map-filter-indicators");
  const firstStrip = slot.children[0], secondStrip = slot.children[1];
  const firstEdit = elementsByClass(firstStrip, "map-filter-edit")[0];
  const secondEdit = elementsByClass(secondStrip, "map-filter-edit")[0];
  secondEdit.focus();
  view.render([second, first], first.key);
  assert.equal(documentContext.activeElement, secondEdit);
  view.render([first, second], first.key);
  const secondZoom = elementsByClass(secondStrip, "map-filter-zoom")[0];
  assert.ok(secondZoom, "the filtered layer has a direct zoom action");
  assert.equal(secondZoom.textContent, "Zoom to filtered features");
  secondZoom.focus();
  view.render([second, first], first.key);
  assert.deepEqual(slot.children, [secondStrip, firstStrip]);
  assert.equal(documentContext.activeElement, secondZoom);
  secondZoom.dispatchEvent(new Event("click"));
  assert.deepEqual(zoomed, [second.key]);
  assert.deepEqual(opened, []);
  assert.equal(secondZoom.textContent, "Cancel zoom");
  secondZoom.dispatchEvent(new Event("click"));
  assert.equal(secondZoom.textContent, "Zoom to filtered features");
  assert.equal(elementsByClass(secondStrip, "map-filter-zoom-status")[0].textContent, "Zoom cancelled.");
  firstEdit.dispatchEvent(new Event("click"));
  secondEdit.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [first.key, second.key]);
  view.render([{...second, visible: false}, first], first.key);
  assert.deepEqual(slot.children, [firstStrip]);
  assert.equal(slot.hidden, false);
  view.render([{...first, filterActive: false}], first.key);
  assert.equal(slot.hidden, true);
  assert.equal(slot.children.length, 0);
  view.render([second], second.key);
  const returned = elementsByClass(slot, "map-filter-edit")[0];
  returned.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [first.key, second.key, second.key]);
});

const LAYERS = [
  {
    key: "temperature",
    datasetKind: "raster", capabilities: {calculations: true},
    item: { collection: "climate", id: "temperature-annual" },
    label: "Global surface temperature anomaly (1981–2010 baseline)",
    visible: true,
    opacity: 0.42,
    styleClipboard: {
      canCopy: true,
      canPaste: false,
      pasting: false,
      pasteReason: "Copy a layer style before pasting.",
    },
    error: null,
    legend: gradientLegend({
      minimum: -10,
      midpoint: 0,
      maximum: 15,
      minimumColor: "#0000ff",
      midpointColor: "#ffffff",
      maximumColor: "#ff0000",
    }),
  },
  {
    key: "vegetation",
    datasetKind: "raster", capabilities: {calculations: true},
    item: { collection: "vegetation", id: "health-index" },
    label: "Vegetation health index",
    visible: true,
    opacity: 1,
    styleClipboard: {
      canCopy: true,
      canPaste: false,
      pasting: false,
      pasteReason: "Copy a layer style before pasting.",
    },
    error: null,
    legend: gradientLegend({
      minimum: 0,
      midpoint: 50,
      maximum: 100,
      minimumColor: "#30123b",
      midpointColor: "#a4fc3c",
      maximumColor: "#7a0403",
    }),
  },
  {
    key: "moisture",
    datasetKind: "raster", capabilities: {calculations: true},
    item: { collection: "soil", id: "moisture-anomaly" },
    label: "Soil moisture anomaly",
    visible: false,
    opacity: 0.75,
    styleClipboard: {
      canCopy: true,
      canPaste: false,
      pasting: false,
      pasteReason: "Copy a layer style before pasting.",
    },
    error: "Statistics unavailable.",
    legend: gradientLegend({
      minimum: -5,
      midpoint: 1,
      maximum: 9,
      minimumColor: "#5e4fa2",
      midpointColor: "#ffffbf",
      maximumColor: "#9e0142",
    }),
  },
];

test("renaming a time cube edits the base and previews the changing observation", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layer = {...LAYERS[0], item: null, sourceName: "Forest cover", customName: "Baseline",
    nameSuffix: " (snapshot at 1999)", label: "Baseline (snapshot at 1999)"};
  const saved = [];
  view.bind({onRename: (key, name) => saved.push([key, name])});
  view.render([layer], layer.key);
  const list = doc.querySelector("#raster-layer-list");
  const name = actionControl(list.children[0], "name");
  assert.equal(name.textContent, layer.label);
  assert.equal(name.title, `Make ${layer.label} current`);
  assert.equal(name.getAttribute("aria-label"), name.title);
  actionControl(list.children[0], "details").dispatchEvent(new Event("click"));
  assert.equal(list.querySelector(".map-layer-details").hidden, false);
  actionControl(list.children[0], "rename").dispatchEvent(new Event("click"));
  const form = elementsByClass(list, "map-layer-name-editor")[0];
  assert.ok(form.closest(".map-layer-title"));
  const input = actionControl(form, "rename");
  assert.equal(input.value, "Baseline");
  input.value = "Study 2010";
  input.dispatchEvent(new Event("input"));
  assert.match(subtreeText(form), /Study 2010 \(snapshot at 1999\)/);
  view.render([{...layer, nameSuffix: " (snapshot at 2020)", label: "Baseline (snapshot at 2020)"}], layer.key);
  assert.match(subtreeText(form), /Study 2010 \(snapshot at 2020\)/);
  assert.equal(doc.activeElement, input);
  assert.equal(input.value, "Study 2010");
  input.dispatchEvent(interactionEvent("keydown", {key: "Enter", isComposing: true}));
  assert.deepEqual(saved, []);
  input.dispatchEvent(interactionEvent("keydown", {key: "Enter"}));
  assert.deepEqual(saved, [[layer.key, "Study 2010"]]);
});

test("inline Rename preserves draft text across refreshes, validates, saves and resets", () => {
  const documentContext = new FakeLayerStackDocument(), view = new MapLayerStackView(documentContext);
  const layer = { ...LAYERS[0], sourceName: "source.tif" }, renamed = [];
  view.bind({ onRename(key, name) {
    if (name === " ") throw new Error("Layer name must contain 1 to 160 characters.");
    renamed.push([key, name]);
    layer.customName = name;
    layer.label = name ?? layer.sourceName;
    view.render([layer], layer.key, {key, action: "rename"});
  } });
  view.render([layer], layer.key);
  const list = documentContext.querySelector("#raster-layer-list");
  const title = list.children[0].querySelector(".map-layer-title");
  const pencil = actionControl(list.children[0], "rename");
  assert.equal(title.children[2].dataset.layerAction, "rename", "the pencil must sit immediately after the layer name");
  assert.ok(pencil.querySelector("svg"));
  pencil.dispatchEvent(new Event("click"));
  let form = elementsByClass(list, "map-layer-name-editor")[0];
  assert.ok(form.closest(".map-layer-title"));
  assert.equal(list.querySelector(".raster-layer-name"), null);
  assert.equal(list.querySelector(".map-layer-details").hidden, true);
  const input = actionControl(form, "rename");
  assert.equal(input.value, layer.label);
  assert.equal(input.getAttribute("aria-label"), "Layer name");
  assert.equal(documentContext.activeElement, input);
  input.value = "Draft\ntitle";
  input.dispatchEvent(new Event("input"));
  view.render([layer], layer.key);
  assert.equal(elementsByClass(list, "map-layer-name-editor")[0], form);
  assert.equal(input.value, "Draft title");
  assert.equal(documentContext.activeElement, input);
  input.value = " ";
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  assert.equal(form.querySelector("p").hidden, false);
  assert.match(form.querySelector("p").textContent, /1 to 160/);
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.equal(documentContext.activeElement, input);
  input.value = "<b>Forests</b>";
  input.dispatchEvent(new Event("input"));
  assert.equal(form.querySelector("p").hidden, true);
  assert.equal(form.querySelector("button").type, "submit");
  assert.equal(form.querySelector("button").getAttribute("aria-label"), "Save layer name");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  assert.deepEqual(renamed, [[layer.key, "<b>Forests</b>"]]);
  assert.equal(elementsByClass(list, "map-layer-name-editor").length, 0);
  assert.equal(subtreeText(elementsByClass(list, "raster-layer-name")[0]), "<b>Forests</b>");
  assert.equal(documentContext.activeElement, actionControl(list.children[0], "rename"));
  assert.equal(list.querySelector(".map-layer-details").hidden, true);
  actionControl(list.children[0], "details").dispatchEvent(new Event("click"));
  actionControl(list.children[0], "reset-name").dispatchEvent(new Event("click"));
  assert.deepEqual(renamed.at(-1), [layer.key, null]);
  assert.equal(list.querySelector(".raster-layer-name").textContent, "source.tif");
  assert.equal(list.querySelector('[data-layer-action="reset-name"]'), null);
  assert.equal(list.querySelector(".map-layer-details").hidden, true);
  actionControl(list.children[0], "details").dispatchEvent(new Event("click"));
  const menuRename = actionControl(list.children[0], "menu-rename");
  menuRename.focus();
  menuRename.dispatchEvent(new Event("click"));
  form = elementsByClass(list, "map-layer-name-editor")[0];
  assert.equal(list.querySelector(".map-layer-details").hidden, true);
  actionControl(form, "rename").value = "Discard me";
  form.dispatchEvent(interactionEvent("keydown", { key: "Escape" }));
  assert.equal(elementsByClass(list, "map-layer-name-editor").length, 0);
  assert.equal(renamed.length, 2);
  assert.equal(documentContext.activeElement, actionControl(list.children[0], "rename"));
  assert.equal(list.querySelector(".raster-layer-name").textContent, "source.tif");
  view.render([{ ...layer, item: null, sourceName: null, datasetKind: "annotation" }], layer.key);
  assert.equal(elementsByClass(list, "map-layer-name-editor").length, 0);
  assert.equal(elementsByClass(list, "secondary-button").some(button => button.dataset.layerAction === "rename"), false);
  assert.equal(list.querySelector('[data-layer-action="menu-rename"]'), null);
});

test("named local outputs expose Rename and full keyboard-inspectable names", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const label = "Coverage · A long named model run · 2026_10_12_14_35_22";
  const layer = {...LAYERS[0], item: null, label, sourceName: label,
    group: {id: "run", label: "A long named model run · 2026_10_12_14_35_22", actionLabel: "Delete run and results"}};
  const actions = [];
  view.bind({onRename() {}, onGroupAction: id => actions.push(id)});
  view.render([layer], layer.key);
  const list = doc.querySelector("#raster-layer-list");
  assert.ok(actionControl(list.children[0], "rename"));
  const name = elementsByClass(list, "raster-layer-name")[0];
  assert.equal(subtreeText(name), label);
  assert.equal(name.tagName, "BUTTON");
  assert.match(name.title, /2026_10_12_14_35_22/);
  const group = elementsByClass(list, "map-layer-group-name")[0];
  assert.equal(group.textContent, layer.group.label);
  assert.equal(group.tabIndex, 0);
  assert.equal(group.title, layer.group.label);
  assert.match(list.children[0].getAttribute("aria-label"), /A long named model run/);
  name.focus();
  const second = {...layer, key: "area", label: "Area — restoration"};
  view.render([layer, second], layer.key);
  assert.deepEqual(elementsByClass(list, "map-layer-group-name").map(heading => heading.textContent), [layer.group.label]);
  assert.deepEqual(elementsByClass(list, "raster-layer-name").map(button => button.textContent), [label, second.label]);
  assert.equal(doc.activeElement, elementsByClass(list, "raster-layer-name")[0]);
  actionControl(list.children[0], "group-action").dispatchEvent(new Event("click"));
  assert.deepEqual(actions, [layer.group.id]);
});

test("heading counts retained layers through mixed, hidden, single-type, and empty maps", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const counts = doc.querySelector("#map-layer-counts");
  const folded = doc.querySelector("#folded-layer-count");
  const vector = { ...LAYERS[0], datasetKind: "vector", key: "boundaries" };
  const otherVector = { ...vector, key: "points", visible: false };

  view.render([], null);
  assert.equal(counts.textContent, "0");
  view.render([...LAYERS, vector, otherVector], null);
  assert.equal(counts.textContent, "5");
  view.render([otherVector, vector, ...LAYERS].map(layer => ({ ...layer, visible: false })), null);
  assert.equal(counts.textContent, "5");
  assert.equal(folded.textContent, "5");
  view.render([LAYERS[0], vector], null);
  assert.equal(counts.textContent, "2");
  view.render([vector, otherVector], null);
  assert.equal(counts.textContent, "2");
  view.render([LAYERS[0]], null);
  assert.equal(counts.textContent, "1");
  assert.equal(counts.title, "1 map layer");
  view.render([], null);
  assert.equal(counts.textContent, "0");
  assert.equal(folded.textContent, "0");
});

test("rows retain identity, map, style, clipboard, and removal actions", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  view.render(LAYERS, "vegetation");
  const rows = doc.querySelector("#raster-layer-list").children;
  assert.equal(rows.length, 3);
  for (const [index, row] of rows.entries()) {
    assert.equal(row.tagName, "LI");
    assert.equal(row.classList.contains("is-active"), false);
    assert.equal(subtreeText(elementsByClass(row, "raster-layer-name")[0]), LAYERS[index].label);
    assert.equal(elementsByClass(row, "raster-layer-legend").length, 0);
    assert.equal(elementsByClass(row, "raster-layer-opacity").length, 0);
    assert.equal(actionControl(row, "style").getAttribute("aria-controls"), "layer-style-editor");
    assert.match(actionControl(row, "style").getAttribute("aria-label"), /^Style /);
    assert.match(actionControl(row, "zoom").getAttribute("aria-label"), /^Zoom to /);
    assert.match(actionControl(row, "info").getAttribute("aria-label"), /^Layer details for /);
    assert.equal(actionControl(row, "copy-style").disabled, false);
    assert.equal(subtreeText(actionControl(row, "copy-style")), "Copy style");
    assert.match(elementsByClass(row, "map-layer-action-tooltip")[0].textContent, /Copy style and opacity/);
    assert.match(actionControl(row, "copy-style").getAttribute("aria-label"), /^Copy style from /);
    assert.throws(() => actionControl(row, "paste-style"));
    assert.match(actionControl(row, "reorder").getAttribute("aria-label"), /position \d of 3/);
    assert.equal(actionControl(row, "reorder").getAttribute("aria-pressed"), "false");
    assert.equal(actionControl(row, "visibility").type, "checkbox");
    assert.equal(actionControl(row, "visibility").checked, LAYERS[index].visible);
  }
  assert.equal(actionControl(rows[2], "visibility").disabled, false);
  assert.throws(() => actionControl(rows[0], "move-up"));
  assert.throws(() => actionControl(rows[2], "move-down"));
  assert.equal(actionControl(rows[0], "menu-remove").textContent, "Remove from map");
  assert.match(actionControl(rows[0], "menu-remove").title, /Remove from map/);
  assert.ok(elementsByClass(rows[0], "map-layer-details")[0].contains(actionControl(rows[0], "menu-remove")));
  assert.equal(elementsByClass(rows[0], "raster-layer-actions").length, 0);
  assert.equal(elementsByClass(rows[2], "raster-layer-error")[0].textContent, "Statistics unavailable.");
  assert.equal(doc.querySelector("#raster-layer-stack").hidden, false);
});

test("an uploaded vector keeps map controls without an unavailable Catalog Info action", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  view.render([{ ...LAYERS[0], item: null, datasetKind: "vector", canInfo: false, canFilter: true }], null);
  const row = doc.querySelector("#raster-layer-list").children[0];
  assert.equal(actionControl(row, "info").textContent, "Layer details");
  assert.throws(() => actionControl(row, "source-info"));
  for (const action of ["style", "filter", "zoom", "visibility", "copy-style", "remove"]) actionControl(row, action);
});

test("layer names notify Lasso, update only a visible 1D histogram and never open a panel", () => {
  const doc = new FakeLayerStackDocument(), events = [], current = [];
  const dimensions = doc.createElement("input");
  doc.elements.set("#raster-comparison-mode", dimensions);
  const visitorAvailability = {histogramBox: true};
  const dependencies = {
    document: doc, MapLayerStackView, visitorAvailability, isSharedViewer: false, heatMap: null,
    mapInteractionTools: {followCurrentLayer: key => current.push(key)},
    histogramHeaders: new Set(["histogram-placement", "histogram"]), dimensions,
    latestHistogramPresentation: null,
    mapInspection: {inspectAreaHistogram: () => events.push("open histogram")},
    inspectRetainedMapLayer: () => events.push("open details"),
    inspectRaster: layer => events.push(layer.key),
    showInspectionKey: () => events.push("replace paired subject"),
  };
  const main = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
  const binding = main.slice(main.indexOf("const mapLayerStackView ="), main.indexOf("let rasterClips ="));
  const {view, show} = new Function(...Object.keys(dependencies), `
    let activeSamplingTool = null;
    ${binding}
    return {view: mapLayerStackView, show: tool => { activeSamplingTool = tool; }};
  `)(...Object.values(dependencies));
  const raster = {...LAYERS[0], datasetKind: "raster"};
  const vector = {...LAYERS[1], datasetKind: "vector"};
  view.render([raster, vector], null);
  const [first, second] = view.list.children.map(row => actionControl(row, "name"));
  for (const tool of [null, "raster-series", "point"]) {
    show(tool);
    first.dispatchEvent(new Event("click"));
    assert.equal(first.getAttribute("aria-current"), "true");
    first.dispatchEvent(interactionEvent("keydown", {key: "ArrowDown"}));
    assert.equal(second.getAttribute("aria-current"), "true");
    assert.deepEqual(events, []);
  }
  assert.deepEqual(current, [raster.key, vector.key, raster.key, vector.key, raster.key, vector.key]);
  second.dispatchEvent(interactionEvent("click", {ctrlKey:true}));
  assert.equal(current.length, 6, "Removal selection does not change the Lasso target");
  show("histogram");
  second.dispatchEvent(interactionEvent("keydown", {key: "ArrowUp"}));
  second.dispatchEvent(new Event("click"));
  assert.deepEqual(events, [raster.key]);
  dimensions.checked = true;
  first.dispatchEvent(new Event("click"));
  second.dispatchEvent(new Event("click"));
  dimensions.checked = false;
  visitorAvailability.histogramBox = false;
  first.dispatchEvent(new Event("click"));
  assert.equal(first.getAttribute("aria-current"), "true");
  assert.deepEqual(events, [raster.key]);
});

test("names make adjacent layers current without changing visibility and More keeps every layer action", () => {
  const doc = new FakeLayerStackDocument(), currentKeys = [];
  const view = new MapLayerStackView(doc, {onCurrentLayerChange: layer => currentKeys.push(layer.key)});
  const raster = {...LAYERS[0], datasetKind: "raster", capabilities: {calculations: true}, legend: {kind: "fixed", label: "Raster"}};
  const vector = {...LAYERS[1], datasetKind: "vector", capabilities: undefined, canFilter: true, canEditFieldDisplay: true, visible: false};
  const opened = [], removals = [], downloads = [];
  view.bind({onInfo: layer => opened.push(layer.key), onEditFieldDisplay: key => opened.push(key),
    onDownload: key => downloads.push(key), onRemove: key => removals.push(key)});
  view.render([raster, vector], null);
  const [rasterRow, vectorRow] = view.list.children;
  for (const row of [rasterRow, vectorRow]) {
    const menu = elementsByClass(row, "map-layer-details")[0], name = actionControl(row, "name");
    const [grip, eye, zoom, title, style, more, remove] = row.children;
    assert.deepEqual([grip, eye, zoom, title.children[0], title.children[1], style, more].map(element => element.dataset.layerAction),
      ["reorder", "visibility", "zoom", "legend", "name", "style", "details"]);
    const openedBeforeClick = opened.length;
    name.dispatchEvent(new Event("click"));
    assert.equal(currentKeys.at(-1), row.dataset.layerKey);
    assert.equal(menu.hidden, true);
    assert.equal(opened.length, openedBeforeClick);
    more.dispatchEvent(new Event("click"));
    assert.equal(more.getAttribute("aria-controls"), menu.id);
    assert.equal(more.getAttribute("aria-expanded"), "true");
    actionControl(row, "info").dispatchEvent(new Event("click"));
    assert.equal(opened.at(-1), row.dataset.layerKey);
    menu.dispatchEvent(interactionEvent("keydown", { key: "Escape" }));
    assert.equal(menu.hidden, true);
    assert.equal(doc.activeElement, more);
    assert.equal(remove.dataset.layerAction, "remove", "the quick remove button follows More on the row");
    assert.equal(remove.textContent, "×");
    assert.ok(remove.getAttribute("aria-label").includes(name.textContent));
    remove.dispatchEvent(new Event("click"));
    assert.equal(removals.at(-1), row.dataset.layerKey);
    more.dispatchEvent(new Event("click"));
    assert.equal(more.getAttribute("aria-expanded"), "true");
    assert.equal(menu.hidden, false);
    for (const action of ["menu-rename", "copy-style", "info", "menu-remove"]) {
      const button = actionControl(row, action);
      assert.ok(menu.contains(button));
      assert.ok(subtreeText(button).trim(), action + " needs a visible label");
      assert.ok(button.children.some(child => child.tagName === "SVG"), action + " needs an icon");
    }
    actionControl(row, "menu-remove").dispatchEvent(new Event("click"));
    assert.deepEqual(removals.slice(-2), [row.dataset.layerKey, row.dataset.layerKey]);
    for (const action of ["zoom", "rename"]) {
      const button = actionControl(row, action);
      assert.equal(button.tagName, "BUTTON");
      assert.ok(button.getAttribute("aria-label").endsWith(row.getAttribute("aria-label")));
      assert.equal(button.children[0].getAttribute("aria-hidden"), "true");
      assert.equal(button.children[0].getAttribute("focusable"), "false");
    }
    name.dispatchEvent(new Event("click"));
    assert.equal(menu.hidden, true);
    assert.equal(name.getAttribute("aria-current"), "true");
    assert.equal(more.getAttribute("aria-expanded"), "false");
  }
  actionControl(rasterRow, "details").dispatchEvent(new Event("click"));
  for (const action of ["calculate", "legend-inclusion", "download"]) assert.ok(actionControl(rasterRow, action).closest(".map-layer-details"));
  const statistics = actionControl(rasterRow, "calculate");
  assert.equal(statistics.textContent, "Statistics for visible rasters");
  assert.equal(statistics.getAttribute("aria-label"), "Statistics for visible rasters — " + raster.label + " menu");
  assert.equal(statistics.title, statistics.getAttribute("aria-label"));
  assert.equal(actionControl(rasterRow, "info").textContent, "Layer details");
  assert.equal(actionControl(rasterRow, "style").textContent, "Style", "layers without a swatch keep a visible Style action");
  assert.equal(actionControl(vectorRow, "info").textContent, "Layer details");
  const download = actionControl(vectorRow, "download");
  assert.equal(download.textContent, "Download");
  assert.match(download.getAttribute("aria-label"), /Download vector/);
  assert.ok(!download.getAttribute("aria-haspopup"));
  actionControl(rasterRow, "name").dispatchEvent(interactionEvent("keydown", {key: "ArrowDown"}));
  assert.equal(doc.activeElement, actionControl(vectorRow, "name"));
  assert.equal(currentKeys.at(-1), vector.key);
  assert.equal(actionControl(vectorRow, "visibility").checked, false);
  actionControl(vectorRow, "details").dispatchEvent(new Event("click"));
  assert.equal(elementsByClass(rasterRow, "map-layer-details")[0].hidden, true);
  assert.equal(actionControl(rasterRow, "name").getAttribute("aria-current"), "false");
  assert.equal(actionControl(rasterRow, "details").getAttribute("aria-expanded"), "false");
  const editor = actionControl(vectorRow, "edit-field-display");
  assert.ok(editor.closest(".map-layer-details"));
  assert.ok(actionControl(vectorRow, "filter").closest(".map-layer-details"));
  editor.dispatchEvent(new Event("click"));
  assert.deepEqual(opened, [raster.key, vector.key, vector.key]);
  assert.throws(() => actionControl(rasterRow, "edit-field-display"));
  download.dispatchEvent(new Event("click"));
  assert.deepEqual(downloads, [vector.key]);
  view.render([{...vector, filterActive: true}], null);
  const filteredDownload = actionControl(view.list.children[0], "download");
  assert.equal(filteredDownload.textContent, "Download whole layer");
  assert.match(filteredDownload.getAttribute("aria-label"), /^Download whole layer: /);
});

test("More shares the chosen catalog view, temporal observation or drawing and omits private sources", () => {
  const view = new MapLayerStackView(new FakeLayerStackDocument()), shared = [];
  view.bind({onShareLayer: layer => shared.push(layer.key)});
  const layers = [LAYERS[0], {...LAYERS[0], key: "second-view"},
    {...LAYERS[0], key: "july", item: null, sourceOrigin: "catalog"},
    {...LAYERS[0], key: "boundary", item: null, datasetKind: "annotation"},
    ...["upload", "runArtifact"].map(sourceOrigin => ({...LAYERS[0], item: null, key: sourceOrigin, sourceOrigin}))];
  view.render(layers, null);
  for (const [index, layer] of layers.entries()) {
    const row = view.list.children[index];
    if (index >= 4) { assert.throws(() => actionControl(row, "share")); continue; }
    actionControl(row, "details").dispatchEvent(new Event("click"));
    const button = actionControl(row, "share");
    assert.ok(button.closest(".map-layer-details"));
    assert.equal(button.getAttribute("aria-label"), `Share layer link for ${layer.label}`);
    button.dispatchEvent(new Event("click"));
  }
  assert.deepEqual(shared, layers.slice(0, 4).map(layer => layer.key));
  assert.match(actionControl(view.list.children[3], "share").getAttribute("aria-description") ?? "", /creating browser/);
  view.render([{...layers[3], collaborativeDrawing: true}], null);
  assert.match(actionControl(view.list.children[0], "share").getAttribute("aria-description"), /hidden.*join.*own polygons/);
});

test("Download opens the requested raster view from its own More actions", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const opened = [];
  view.bind({onDownload: key => opened.push(key)});
  const original = {...LAYERS[0], datasetKind: "raster", capabilities: {calculations: true}};
  const copy = {...original, key: "biomass-copy", label: "Forest biomass", visible: false};
  const unavailable = {...LAYERS[1], datasetKind: "raster", capabilities: {calculations: false}};
  view.render([original, copy, unavailable], original.key);
  const [originalRow, copyRow, unavailableRow] = view.list.children;
  for (const [row, layer] of [[copyRow, copy], [originalRow, original]]) {
    const more = actionControl(row, "details");
    more.dispatchEvent(new Event("click"));
    assert.equal(more.getAttribute("aria-expanded"), "true");
    const download = actionControl(row, "download");
    assert.ok(elementsByClass(row, "map-layer-details")[0].contains(download));
    assert.ok(download.getAttribute("aria-label").includes(layer.label));
    download.dispatchEvent(new Event("click"));
  }
  assert.deepEqual(opened, [copy.key, original.key]);
  assert.throws(() => actionControl(unavailableRow, "download"), /expected one download/);
});

test("a disabled or unsuccessful copy leaves ordinary layer actions available", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc), actions = [];
  view.bind({onCopyStyle: key => { actions.push(key); return null; }});
  for (const canCopy of [false, true]) {
    view.render([{...LAYERS[0], styleClipboard: {canCopy}}], null);
    const row = view.list.children[0];
    const copy = actionControl(row, "copy-style");
    assert.ok(elementsByClass(row, "map-layer-details")[0].contains(copy));
    assert.equal(copy.getAttribute("aria-disabled"), String(!canCopy));
    copy.dispatchEvent(new Event("click"));
    assert.throws(() => actionControl(row, "style-target"));
    assert.equal(actionControl(row, "visibility").disabled, false);
  }
  assert.deepEqual(actions, [LAYERS[0].key]);
  view.unbind();
});

test("clipboard explanations debounce hover, open immediately on focus, and clean up on Escape, scrolling and rerender", t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  view.render([{...LAYERS[0], styleClipboard: {...LAYERS[0].styleClipboard, canCopy: true}}], null);
  let row = doc.querySelector("#raster-layer-list").children[0];
  let copy = actionControl(row, "copy-style");
  const tooltip = actionTooltip(row, "copy-style");
  copy.dispatchEvent(new Event("pointerenter"));
  t.mock.timers.tick(79);
  assert.equal(tooltip.hidden, true);
  t.mock.timers.tick(1);
  assert.equal(tooltip.popoverOpen, true);
  copy.dispatchEvent(new Event("pointerleave"));
  tooltip.dispatchEvent(new Event("pointerenter"));
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, false, "the explanation remains readable under the pointer");
  let workspaceEscapes = 0;
  doc.addEventListener("keydown", () => workspaceEscapes++);
  const dismiss = interactionEvent("keydown", {key: "Escape"});
  doc.dispatchEvent(dismiss);
  assert.equal(tooltip.hidden, true, "Escape dismisses a hover tooltip even when focus is elsewhere");
  assert.equal(dismiss.defaultPrevented, true);
  assert.equal(workspaceEscapes, 0, "the same Escape must not collapse the contents panel");
  doc.dispatchEvent(interactionEvent("keydown", {key: "Escape"}));
  assert.equal(workspaceEscapes, 1, "a later Escape remains available to the owning workspace");
  copy.focus();
  copy.dispatchEvent(new Event("focus"));
  assert.equal(tooltip.hidden, false, "keyboard focus does not wait for the hover delay");
  copy.dispatchEvent(new Event("pointerenter"));
  copy.dispatchEvent(new Event("pointerleave"));
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, false, "a quick pointer crossing cannot hide a keyboard-focused explanation");
  tooltip.dispatchEvent(new Event("pointerenter"));
  tooltip.dispatchEvent(new Event("pointerleave"));
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, false, "leaving the tooltip also preserves its focused action's explanation");
  doc.querySelector("#map-layers-show-all").focus();
  copy.dispatchEvent(new Event("blur"));
  assert.equal(tooltip.hidden, true, "moving keyboard focus away dismisses the explanation");
  copy.dispatchEvent(new Event("focus"));
  doc.dispatchEvent(new Event("scroll"));
  assert.equal(tooltip.hidden, true);
  copy.dispatchEvent(new Event("pointerenter"));
  view.render([{...LAYERS[0], styleClipboard: {...LAYERS[0].styleClipboard, canCopy: true}}], null);
  t.mock.timers.tick(100);
  assert.equal(tooltip.hidden, true, "a removed row cannot display a delayed explanation");
  row = doc.querySelector("#raster-layer-list").children[0];
  copy = actionControl(row, "copy-style");
  const nextTooltip = actionTooltip(row, "copy-style");
  copy.dispatchEvent(interactionEvent("pointerdown", {pointerType: "touch"}));
  assert.equal(nextTooltip.hidden, false);
  doc.dispatchEvent(new Event("pointerdown"));
  assert.equal(nextTooltip.hidden, true);
  copy.dispatchEvent(new Event("pointerenter"));
  view.unbind();
  t.mock.timers.tick(100);
  assert.equal(nextTooltip.hidden, true, "destruction cancels pending hover work");
});

test("direct utility actions retain focus on refresh and after inline naming", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const list = doc.querySelector("#raster-layer-list");
  view.render(LAYERS, null);
  actionControl(list.children[0], "info").focus();
  view.render(LAYERS, null);
  assert.equal(doc.activeElement, actionControl(list.children[0], "info"));
  view.render(LAYERS, null, { key: LAYERS[0].key, action: "rename" });
  assert.equal(doc.activeElement, actionControl(list.children[0], "rename"));
  assert.equal(doc.activeElement.hidden, false);
});

test("the Style preview uses its existing editor action and remains available while Legend is expanded", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const styled = [];
  view.bind({ onStyle: key => styled.push(key) });
  view.render(LAYERS, null);
  const row = doc.querySelector("#raster-layer-list").children[0];
  const style = actionControl(row, "style");
  const preview = elementsByClass(row, "map-layer-color-key")[0];
  assert.ok(style.contains(preview));
  assert.equal(style.children.length, 1, "the swatch opens Style without a second pencil");
  assert.ok(preview.title.startsWith(`Style ${LAYERS[0].label}`));
  assert.equal(style.getAttribute("aria-controls"), "layer-style-editor");
  assert.equal(style.getAttribute("aria-expanded"), "false");
  assert.equal(row.children.includes(style), true);
  assert.equal(actionControl(row, "legend").contains(preview), false);
  style.dispatchEvent(new Event("click"));
  assert.deepEqual(styled, [LAYERS[0].key]);
  assert.equal(elementsByClass(row, "map-layer-legend")[0].hidden, true, "Style does not open Legend");
  actionControl(row, "details").dispatchEvent(new Event("click"));
  actionControl(row, "legend").dispatchEvent(new Event("click"));
  assert.equal(style.hidden, false);
  assert.equal(preview.hidden, false);
  assert.ok(row.children.includes(style));
  style.dispatchEvent(new Event("click"));
  assert.deepEqual(styled, [LAYERS[0].key, LAYERS[0].key]);
});

test("The inline legend retains disclosure and focus independently of More actions and visibility", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const visibility = [];
  view.bind({ onVisibility: (...args) => visibility.push(args) });
  view.render(LAYERS, null);
  const list = doc.querySelector("#raster-layer-list");
  let row = list.children[0];
  const trigger = actionControl(row, "legend"), panel = elementsByClass(row, "map-layer-legend")[0];
  const details = elementsByClass(row, "map-layer-details")[0];
  assert.ok(trigger.classList.contains("map-layer-legend-trigger"));
  assert.match(trigger.getAttribute("aria-label"), /^Legend for /);
  assert.ok(!details.contains(trigger));
  assert.ok(!details.contains(panel));
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(trigger.getAttribute("aria-controls"), panel.id);
  assert.equal(panel.hidden, true);
  assert.equal(panel.getAttribute("role"), "group");
  assert.match(panel.getAttribute("aria-label"), /^Legend for /);
  assert.equal(actionControl(row, "visibility").contains(trigger), false);
  actionControl(row, "details").dispatchEvent(new Event("click"));
  trigger.dispatchEvent(new Event("click"));
  assert.equal(trigger.hidden, false, "the chevron stays available to close the key");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(panel.hidden, false);
  assert.ok(doc.activeElement === trigger);
  actionControl(row, "details").focus();
  actionControl(row, "details").dispatchEvent(new Event("click"));
  assert.equal(details.hidden, true);
  view.render(LAYERS, null);
  row = list.children[0];
  assert.equal(elementsByClass(row, "map-layer-details")[0].hidden, true, "refresh preserves the closed parent disclosure");
  assert.equal(doc.activeElement, actionControl(row, "details"));
  actionControl(row, "details").dispatchEvent(new Event("click"));
  assert.equal(elementsByClass(row, "map-layer-details")[0].hidden, false);
  assert.equal(elementsByClass(row, "map-layer-legend")[0].hidden, false, "reopening More actions restores the expanded legend");
  actionControl(row, "legend-inclusion").focus();
  view.render(LAYERS, null);
  row = list.children[0];
  assert.equal(elementsByClass(row, "map-layer-details")[0].hidden, false);
  assert.equal(elementsByClass(row, "map-layer-legend")[0].hidden, false);
  assert.equal(doc.activeElement, actionControl(row, "legend-inclusion"));
  actionControl(row, "legend").dispatchEvent(new Event("click"));
  assert.equal(actionControl(row, "legend").hidden, false);
  assert.equal(doc.activeElement, actionControl(row, "legend"));
  assert.deepEqual(visibility, []);
  assert.equal(actionControl(row, "visibility").checked, true);
  actionControl(row, "details").focus();
  actionControl(row, "details").dispatchEvent(new Event("click"));
  view.render(LAYERS, null, { key: LAYERS[0].key, action: "legend-inclusion" });
  assert.equal(elementsByClass(list.children[0], "map-layer-legend")[0].hidden, true, "focusing inclusion leaves the inline key closed");
  assert.equal(elementsByClass(list.children[0], "map-layer-details")[0].hidden, false, "requested legend focus opens More actions");
  assert.equal(doc.activeElement, actionControl(list.children[0], "legend-inclusion"));
  row = list.children[0];
  actionControl(row, "details").focus();
  actionControl(row, "details").dispatchEvent(new Event("click"));
  view.render(LAYERS, null, { key: LAYERS[0].key, action: "legend" });
  assert.equal(elementsByClass(list.children[0], "map-layer-details")[0].hidden, true);
  assert.ok(doc.activeElement === actionControl(list.children[0], "legend"), "focus returns to the inline trigger");
  view.render([], null);
  doc.activeElement = null;
  view.render(LAYERS, null);
  assert.equal(elementsByClass(list.children[0], "map-layer-legend")[0].hidden, true);
  actionControl(list.children[0], "details").dispatchEvent(new Event("click"));
  actionControl(list.children[0], "legend").dispatchEvent(new Event("click"));
  view.unbind();
  doc.activeElement = null;
  view.render(LAYERS, null);
  assert.equal(elementsByClass(list.children[0], "map-layer-legend")[0].hidden, true);
});

test("Escape collapses only an expanded inline legend and returns focus beside the name", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  view.render(LAYERS, null);
  const row = doc.querySelector("#raster-layer-list").children[0];
  const panel = elementsByClass(row, "map-layer-legend")[0];
  actionControl(row, "details").dispatchEvent(new Event("click"));
  actionControl(row, "legend").dispatchEvent(new Event("click"));
  actionControl(row, "legend-inclusion").focus();
  const escape = interactionEvent("keydown", { key: "Escape" });
  panel.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(panel.hidden, true);
  assert.equal(elementsByClass(row, "map-layer-details")[0].hidden, false);
  assert.equal(doc.activeElement, actionControl(row, "legend"));
  const closedEscape = interactionEvent("keydown", { key: "Escape" });
  panel.dispatchEvent(closedEscape);
  assert.equal(closedEscape.defaultPrevented, false, "collapsed legend leaves Escape to the workspace");
});

test("optional analysis role badges are visible and accessible", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  view.render([
    {
      ...LAYERS[0],
      roleBadge: { label: "X", description: "X axis raster" },
    },
    {
      ...LAYERS[1],
      roleBadge: { label: "Y", description: "Y axis raster" },
    },
  ], null);

  const rows = doc.querySelector("#raster-layer-list").children;
  const badges = rows.map((row) => elementsByClass(row, "map-layer-role-badge")[0]);
  assert.deepEqual(badges.map((badge) => badge.textContent), ["X", "Y"]);
  assert.deepEqual(
    badges.map((badge) => badge.getAttribute("aria-label")),
    ["X axis raster", "Y axis raster"],
  );
});

test("neutral classified legends retain their graphic, expansion and focus across updates", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const vector = {
    ...LAYERS[0],
    legend: {
      kind: "graduated",
      label: "risk score",
      entries: [
        { label: "≤ 1", symbol: { shape: "polygon", fill: "#f7fbff", fillOpacity: 0.4, stroke: "#222222", strokeOpacity: 0.8, strokeWidth: 2 } },
        { label: "> 1", symbol: { shape: "polygon", fill: "#08306b", fillOpacity: 0.4, stroke: "#222222", strokeOpacity: 0.8, strokeWidth: 2 } },
      ],
    },
  };

  view.render([vector], null);
  const row = doc.querySelector("#raster-layer-list").children[0];
  const legend = elementsByClass(row, "map-layer-legend")[0];
  const swatches = elementsByClass(legend, "map-layer-legend-swatch");

  assert.equal(legend.tagName, "DIV");
  assert.equal(elementsByClass(legend, "map-layer-legend-field")[0].textContent, "risk score");
  assert.equal(swatches.length, 2);
  const polygon = swatches[0].children[0].children[0];
  assert.equal(polygon.getAttribute("fill"), "#f7fbff");
  assert.equal(polygon.getAttribute("stroke"), "#222222");
  assert.equal(polygon.getAttribute("fill-opacity"), String(0.4 * vector.opacity));
  assert.equal(polygon.getAttribute("stroke-opacity"), String(0.8 * vector.opacity));
  actionControl(row, "details").dispatchEvent(new Event("click"));
  actionControl(row, "legend").dispatchEvent(new Event("click"));
  const updated = { ...vector, opacity: 0.2 };
  view.render([updated], null);
  const nextRow = doc.querySelector("#raster-layer-list").children[0];
  assert.equal(elementsByClass(nextRow, "map-layer-legend")[0].hidden, false);
  assert.ok(doc.activeElement === actionControl(nextRow, "legend"));
  const nextSymbol = elementsByClass(nextRow, "map-layer-legend-swatch")[0].children[0].children[0];
  assert.equal(nextSymbol.getAttribute("fill-opacity"), String(0.4 * 0.2));
  view.render([], null);
  view.render([updated], null);
  assert.equal(elementsByClass(doc.querySelector("#raster-layer-list"), "map-layer-legend")[0].hidden, true);
});

test("fixed symbols retain their compact key and expose on-map inclusion in Legend", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  for (const [shape, tag] of [["polygon", "RECT"], ["line", "PATH"], ["point", "CIRCLE"]]) {
    view.render([{ ...LAYERS[0], opacity: 0.5, legend: { kind: "fixed", label: shape, symbol: {
      shape, fill: shape === "line" ? null : "#ff00ff", fillOpacity: 0.6,
      stroke: "#333333", strokeOpacity: 0.4, strokeWidth: 2, pointSize: 8,
    } } }], null);
    const row = doc.querySelector("#raster-layer-list").children[0];
    const key = elementsByClass(row, "map-layer-color-key")[0];
    assert.ok(actionControl(row, "style").contains(key));
    const symbol = key.children[0].children[0];
    assert.equal(symbol.tagName, tag);
    assert.equal(symbol.getAttribute("fill"), shape === "line" ? "none" : "#ff00ff");
    assert.equal(symbol.getAttribute("stroke-opacity"), "0.2");
    assert.equal(key.getAttribute("role"), "img");
    assert.equal(elementsByClass(row, "map-layer-legend").length, 1);
    assert.equal(actionControl(row, "legend-inclusion").checked, true);
  }
});

test("compact class strips include every color in order, including Other and No value", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  for (const count of [1, 5, 52]) {
    for (const shape of ["polygon", "line", "point"]) {
      const entries = Array.from({ length: count }, (_, index) => ({
        label: index === count - 1 ? "No value" : index === count - 2 ? "Other" : `Class ${index}`,
        symbol: { shape, fill: `#${(index + 100).toString(16).padStart(6, "0")}`, fillOpacity: 0.6,
          stroke: `#${(index + 200).toString(16).padStart(6, "0")}`, strokeOpacity: 0.8, strokeWidth: 2, pointSize: 8 },
      }));
      view.render([{ ...LAYERS[0], opacity: 0.5, legend: { kind: "categories", label: "Risk", entries } }], null);
      const row = doc.querySelector("#raster-layer-list").children[0];
      const key = elementsByClass(row, "map-layer-color-key")[0];
      const strip = elementsByClass(key, "map-layer-legend-palette")[0];
      assert.equal(strip.children.length, count);
      assert.deepEqual(strip.children.map(swatch => swatch.style.backgroundColor),
        entries.map(entry => shape === "line" ? entry.symbol.stroke : entry.symbol.fill));
      assert.ok(strip.children.every(swatch => swatch.style.opacity === (shape === "line" ? "0.4" : "0.3")));
      assert.equal(elementsByClass(row, "map-layer-legend-swatch").length, count, "full symbols remain available");
      assert.equal(key.getAttribute("aria-label"), `Risk: ${count} ${count === 1 ? "class" : "classes"}. Expand the layer legend for all values.`);
    }
  }
});

test("raster ramps expose all three values and use effective opacity", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  view.render([{ ...LAYERS[0], opacity: 0.3, effectiveOpacity: 1 }], null);
  const row = doc.querySelector("#raster-layer-list").children[0];
  const ramps = elementsByClass(row, "map-layer-legend-gradient");
  assert.equal(ramps.length, 2, "compact key and full ramp");
  assert.equal(ramps[0].children[0].style.background, LAYERS[0].legend.gradient);
  assert.equal(ramps[0].children[0].style.opacity, "1");
  const values = elementsByClass(row, "map-layer-legend-values")[0];
  assert.deepEqual(values.children.map(child => child.children[0].textContent), ["Min", "Mid", "Max"]);
  assert.deepEqual(values.children.map(child => child.children[1].textContent), LAYERS[0].legend.labels.map(String));
});

test("inline keys open by copy and expansion leaves the current copy, selection and visibility intact", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const layers = LAYERS.map(layer => ({...layer, visible: true, legend: LAYERS[0].legend}));
  const first = layers[0].key;
  view.render(layers, first);
  const row = view.list.children[1], trigger = actionControl(row, "legend");
  const key = elementsByClass(row, "map-layer-legend")[0];
  assert.ok(key.parentElement === row, "the key belongs immediately below its layer outside More actions");
  assert.equal(elementsByClass(row, "map-layer-details")[0].contains(trigger), false);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  trigger.dispatchEvent(new Event("click"));
  assert.equal(key.hidden, false);
  assert.equal(view.currentLayerKey, first);
  const all = doc.querySelector("#expand-layer-keys");
  if (all.textContent === "Collapse keys") all.dispatchEvent(new Event("click"));
  all.dispatchEvent(new Event("click"));
  assert.equal(all.textContent, "Collapse keys");
  assert.ok([...view.list.children].every(item => !elementsByClass(item, "map-layer-legend")[0].hidden));
  all.dispatchEvent(new Event("click"));
  assert.ok([...view.list.children].every(item => elementsByClass(item, "map-layer-legend")[0].hidden));
  assert.equal(view.currentLayerKey, first);
  assert.equal(view.selectedKeys.size, 0);
  assert.ok(layers.every(layer => layer.visible));
  view.render([layers[0], {...layers[1], legendIncluded: false}, {...layers[0], key: "hidden", visible: false}], first);
  view.setChosenLegends(true);
  assert.deepEqual(view.list.children.map(item => actionControl(item, "legend").getAttribute("aria-expanded")),
    ["true", "false", "false"], "a restored legend only opens keys for visible included copies");
  const chevron = actionControl(view.list.children[0], "legend");
  chevron.dispatchEvent(interactionEvent("keydown", {key: "Escape"}));
  assert.equal(chevron.getAttribute("aria-expanded"), "false");
  assert.ok(doc.activeElement === chevron);
});

test("the inline legend follows the current copy and keeps style and opacity on that copy", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const changes = [];
  view.bind({onStyle: key => changes.push(key), onOpacity: (key, amount) => changes.push([key, amount])});
  const a = {...LAYERS[0], key: "a", label: "Measured", valueUnit: "°C", opacity: 0.5,
    legend: {...LAYERS[0].legend, labels: [13.371, 13.372, 13.373]}};
  const b = {...a, key: "b", label: "Projected", visible: false, legendIncluded: false, effectiveOpacity: 0};
  const title = doc.querySelector("#current-layer-title");
  const slider = doc.querySelector("#current-layer-opacity"), edit = doc.querySelector("#current-layer-style");
  view.render([a, b], "a");
  assert.equal(title.textContent, "Measured (°C)");
  assert.equal(slider.value, "50");
  const ramp = elementsByClass(view.list.children[0], "map-layer-legend")[0];
  assert.equal(ramp.hidden, false);
  const labels = elementsByClass(ramp, "map-layer-legend-values")[0];
  assert.deepEqual(labels.children.map(child => child.children[1].textContent), ["13.371", "13.372", "13.373"]);
  actionControl(view.list.children[1], "details").dispatchEvent(new Event("click"));
  assert.equal(title.textContent, "Measured (°C)");
  actionControl(view.list.children[1], "name").dispatchEvent(new Event("click"));
  assert.match(title.textContent, /Projected/);
  assert.equal(slider.value, "0");
  const projected = elementsByClass(view.list.children[1], "map-layer-legend")[0];
  assert.equal(projected.hidden, false);
  assert.equal(projected.contains(doc.querySelector("#current-layer-legend")), true);
  assert.equal(elementsByClass(projected, "map-layer-legend-gradient")[0].children[0].style.opacity, "0");
  edit.dispatchEvent(new Event("click"));
  slider.value = "37";
  slider.dispatchEvent(new Event("input"));
  view.render([a, {...b, effectiveOpacity: 0.37}], "a", null, "b");
  assert.equal(doc.querySelector("#current-layer-percent").textContent, "37%");
  view.render([a, {...b, opacityLocked: true}], "a");
  assert.equal(slider.disabled, true);
  slider.dispatchEvent(new Event("input"));
  view.render([{...a, styleEditingEnabled: false}], "a");
  assert.equal(title.textContent, "Measured (°C)");
  assert.equal(edit.hidden, true);
  edit.dispatchEvent(new Event("click"));
  slider.dispatchEvent(new Event("input"));
  assert.deepEqual(changes, ["b", ["b", 0.37]]);
  view.render([{...b, key: "replacement"}], "replacement");
  assert.equal(title.textContent, "Hidden · Projected (°C)");
  view.render([], null);
  assert.equal(doc.querySelector("#current-layer-legend").hidden, true);
});

test("direct row actions forward stable identity", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const received = [];
  view.bind({
    onStyle: key => received.push(["style", key]),
    onZoom: key => received.push(["zoom", key]),
    onInfo: layer => received.push(["info", layer.key]),
    onCopyStyle: key => { received.push(["copy-style", key]); return null; },
    onVisibility: (key, visible) => received.push(["visibility", key, visible]),
    onReorder: (key, targetIndex) => received.push(["reorder", key, targetIndex]),
    onRemove: key => received.push(["remove", key]),
  });
  view.render([
    {
      ...LAYERS[0],
      styleClipboard: {canCopy: true},
    },
    ...LAYERS.slice(1),
  ], null);
  const [first, second, third] = doc.querySelector("#raster-layer-list").children;
  actionControl(first, "style").dispatchEvent(new Event("click"));
  actionControl(first, "zoom").dispatchEvent(new Event("click"));
  const more = actionControl(first, "details");
  more.dispatchEvent(new Event("click"));
  assert.equal(more.getAttribute("aria-expanded"), "true");
  actionControl(first, "info").dispatchEvent(new Event("click"));
  assert.equal(more.getAttribute("aria-expanded"), "false");
  actionControl(first, "copy-style").dispatchEvent(new Event("click"));
  const visibility = actionControl(first, "visibility");
  visibility.checked = false;
  visibility.dispatchEvent(new Event("change"));
  actionControl(third, "remove").dispatchEvent(new Event("click"));
  assert.deepEqual(received, [
    ["style", "temperature"],
    ["zoom", "temperature"],
    ["info", "temperature"],
    ["copy-style", "temperature"],
    ["visibility", "temperature", false],
    ["remove", "moisture"],
  ]);
  assert.equal(doc.querySelector("#raster-layer-stack").hidden, false);
  view.unbind();
  actionControl(third, "remove").dispatchEvent(new Event("click"));
  assert.equal(received.length, 6);
});

test("pointer dragging emits one atomic reorder with insertion feedback", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const received = [];
  view.bind({
    onStyle() {},
    onVisibility() {},
    onReorder: (key, targetIndex) => received.push([key, targetIndex]),
    onRemove() {},
  });
  view.render(LAYERS, null);
  const list = documentContext.querySelector("#raster-layer-list");
  const handle = actionControl(list.children[0], "reorder");
  const down = interactionEvent("pointerdown", {
    button: 0,
    isPrimary: true,
    pointerId: 7,
  });
  handle.dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  assert.equal(handle.capturedPointerId, 7);
  assert.equal(list.children[0].classList.contains("is-dragging"), true);

  handle.dispatchEvent(interactionEvent("pointermove", {
    pointerId: 7,
    clientY: 150,
  }));
  assert.equal(list.children[2].classList.contains("is-drop-after"), true);
  assert.ok(documentContext.layerScrollContainer.scrollTop > 0);
  assert.equal(list.scrollTop, 0);
  assert.deepEqual(received, []);

  handle.dispatchEvent(interactionEvent("pointerup", { pointerId: 7 }));
  assert.deepEqual(received, [["temperature", 2]]);
  assert.equal(list.classList.contains("is-reordering"), false);
  assert.equal(list.children[2].classList.contains("is-drop-after"), false);
});

test("pointer dragging onto the top row moves a lower layer to the top", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const received = [];
  view.bind({
    onStyle() {},
    onVisibility() {},
    onReorder: (key, targetIndex) => received.push([key, targetIndex]),
    onRemove() {},
  });
  view.render(LAYERS, null);
  const list = documentContext.querySelector("#raster-layer-list");
  const handle = actionControl(list.children[2], "reorder");
  handle.dispatchEvent(interactionEvent("pointerdown", {
    button: 0,
    isPrimary: true,
    pointerId: 8,
  }));

  // The lower half of the first row is still an unambiguous top-row drop.
  handle.dispatchEvent(interactionEvent("pointermove", {
    pointerId: 8,
    clientY: 40,
  }));
  assert.equal(list.children[0].classList.contains("is-drop-before"), true);

  handle.dispatchEvent(interactionEvent("pointerup", { pointerId: 8 }));
  assert.deepEqual(received, [["moisture", 0]]);
});

test("keyboard reorder moves through the owner and Escape restores the origin", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  let layers = [...LAYERS];
  const received = [];
  view.bind({
    onStyle() {},
    onVisibility() {},
    onReorder: (key, targetIndex) => {
      received.push([key, targetIndex]);
      const sourceIndex = layers.findIndex((layer) => layer.key === key);
      const [layer] = layers.splice(sourceIndex, 1);
      layers.splice(targetIndex, 0, layer);
      view.render(layers, null, { key, action: "reorder" });
    },
    onRemove() {},
  });
  view.render(layers, null);
  let handle = actionControl(
    documentContext.querySelector("#raster-layer-list").children[1],
    "reorder",
  );
  handle.focus();
  const pickUp = "Press Space to pick up.";
  const move = "Use arrow keys to move, Space to drop, or Escape to cancel.";
  const second = "Reorder Vegetation health index, position 2 of 3. ";
  const first = "Reorder Vegetation health index, position 1 of 3. ";
  assert.equal(handle.getAttribute("aria-label"), second + pickUp);
  handle.dispatchEvent(interactionEvent("keydown", { key: " " }));
  assert.equal(handle.getAttribute("aria-pressed"), "true");
  assert.equal(handle.getAttribute("aria-label"), second + move);
  handle.dispatchEvent(interactionEvent("keydown", { key: "ArrowUp" }));
  assert.deepEqual(layers.map((layer) => layer.key), [
    "vegetation", "temperature", "moisture",
  ]);
  handle = documentContext.activeElement;
  assert.equal(handle.dataset.layerAction, "reorder");
  assert.equal(handle.getAttribute("aria-pressed"), "true");
  assert.equal(handle.getAttribute("aria-label"), first + move);

  handle.dispatchEvent(interactionEvent("keydown", { key: "Escape" }));
  assert.deepEqual(layers.map((layer) => layer.key), [
    "temperature", "vegetation", "moisture",
  ]);
  assert.deepEqual(received, [["vegetation", 0], ["vegetation", 1]]);
  assert.equal(handle.getAttribute("aria-pressed"), "false");
  const status = documentContext.querySelector("#raster-layer-stack-status");
  assert.equal(status.textContent, "Vegetation health index reordering cancelled.");
  assert.equal(status.classList.contains("visually-hidden"), true);
  handle = documentContext.activeElement;
  assert.equal(handle.getAttribute("aria-label"), second + pickUp);
  assert.equal(handle.getAttribute("aria-pressed"), "false");

  // A pickup and drop in place never rebuild the row.
  handle.dispatchEvent(interactionEvent("keydown", { key: "Enter" }));
  assert.equal(handle.getAttribute("aria-label"), second + move);
  handle.dispatchEvent(interactionEvent("keydown", { key: "Enter" }));
  assert.equal(handle.getAttribute("aria-label"), second + pickUp);
  assert.equal(handle.getAttribute("aria-pressed"), "false");
  assert.equal(documentContext.activeElement, handle);
  assert.deepEqual(received, [["vegetation", 0], ["vegetation", 1]]);

  handle.dispatchEvent(interactionEvent("keydown", { key: " " }));
  handle.dispatchEvent(interactionEvent("keydown", { key: "ArrowUp" }));
  handle = documentContext.activeElement;
  handle.dispatchEvent(interactionEvent("keydown", { key: " " }));
  assert.equal(handle.getAttribute("aria-label"), first + pickUp);
  assert.equal(handle.getAttribute("aria-pressed"), "false");
  assert.equal(documentContext.activeElement, handle);
  assert.equal(status.textContent, "Vegetation health index dropped at position 1 of 3.");
  handle.dispatchEvent(interactionEvent("keydown", { key: "ArrowDown" }));
  assert.deepEqual(received, [["vegetation", 0], ["vegetation", 1], ["vegetation", 0]]);

  // Picking up a different row releases the previous handle without a move.
  handle.dispatchEvent(interactionEvent("keydown", { key: " " }));
  const other = actionControl(documentContext.querySelector("#raster-layer-list").children[1], "reorder");
  other.focus();
  other.dispatchEvent(interactionEvent("keydown", { key: " " }));
  assert.equal(handle.getAttribute("aria-label"), first + pickUp);
  assert.equal(handle.getAttribute("aria-pressed"), "false");
  other.dispatchEvent(interactionEvent("keydown", { key: "Escape" }));
  assert.ok(other.getAttribute("aria-label").endsWith(pickUp));
  assert.equal(other.getAttribute("aria-pressed"), "false");
  assert.equal(documentContext.activeElement, other);
});

test("the layer list leaves Escape to its owning workspace", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  view.bind({
    onStyle() {},
    onVisibility() {},
    onReorder() {},
    onRemove() {},
  });
  view.render([LAYERS[0]], LAYERS[0].key);
  const root = documentContext.querySelector("#raster-layer-stack");
  const list = documentContext.querySelector("#raster-layer-list");
  const rows = [...list.children];
  const escapeEvent = new Event("keydown", { cancelable: true });
  Object.defineProperty(escapeEvent, "key", { value: "Escape" });

  root.dispatchEvent(escapeEvent);

  assert.equal(escapeEvent.defaultPrevented, false);
  assert.equal(escapeEvent.cancelBubble, false);
  assert.equal(root.hidden, false);
  assert.equal(root.classList.contains("is-collapsed"), false);
  assert.deepEqual(list.children, rows);
  view.unbind();
});

test("visibility and background updates keep the visible row stationary across layout changes", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const list = doc.querySelector("#raster-layer-list"), scroller = doc.layerScrollContainer;
  let extraHeight = 0;
  const createElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const element = createElement(tag);
    if (tag === "li") element.getBoundingClientRect = () => {
      const top = Number(element.dataset.layerIndex) * 100 + extraHeight - scroller.scrollTop;
      return { top, bottom: top + 100, height: 100 };
    };
    return element;
  };
  view.render(LAYERS, null);
  scroller.scrollTop = 120;
  const originalTop = list.children[1].getBoundingClientRect().top;
  const replaceChildren = list.replaceChildren.bind(list);
  list.replaceChildren = (...rows) => {
    replaceChildren(...rows);
    scroller.scrollTop = 0; // Detached content can change the browser's scroll range.
  };
  for (const visible of [false, true, false]) {
    actionControl(list.children[1], "visibility").focus();
    view.render(LAYERS.map(layer => ({ ...layer, visible })), null,
      { key: LAYERS[1].key, action: "visibility" });
    assert.equal(scroller.scrollTop, 120);
    assert.equal(list.children[1].getBoundingClientRect().top, originalTop);
    assert.equal(doc.activeElement.dataset.layerAction, "visibility");
    assert.deepEqual(doc.activeElement.lastFocusOptions, { preventScroll: true });
  }
  // A status row above the viewport grows during rebuilding; preserve the row, not just scrollTop.
  list.replaceChildren = (...rows) => { replaceChildren(...rows); extraHeight = 20; scroller.scrollTop = 0; };
  view.render(LAYERS.map((layer, index) => ({ ...layer, error: index === 0 ? "Rendering failed" : null })), null);
  assert.equal(scroller.scrollTop, 140);
  assert.equal(list.children[1].getBoundingClientRect().top, originalTop);
  assert.equal(doc.activeElement.dataset.layerKey, LAYERS[1].key);
  assert.deepEqual(doc.activeElement.lastFocusOptions, { preventScroll: true });
});

test("MapLayerStackView announces status and retains stable action focus", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  view.render(LAYERS, "temperature");
  const list = documentContext.querySelector("#raster-layer-list");
  const focusedBeforeRender = actionControl(list.children[2], "remove");
  focusedBeforeRender.focus();

  view.render([LAYERS[2], LAYERS[0], LAYERS[1]], "temperature");

  assert.notEqual(documentContext.activeElement, focusedBeforeRender);
  assert.equal(documentContext.activeElement.dataset.layerKey, "moisture");
  assert.equal(documentContext.activeElement.dataset.layerAction, "remove");

  view.render(
    [LAYERS[0], LAYERS[1]],
    "vegetation",
    { key: "vegetation", action: "reorder" },
  );
  assert.equal(documentContext.activeElement.dataset.layerKey, "vegetation");
  assert.equal(documentContext.activeElement.dataset.layerAction, "reorder");
  assert.deepEqual(documentContext.activeElement.lastFocusOptions, { preventScroll: false });

  view.render(
    [LAYERS[1], LAYERS[0]],
    "vegetation",
    { key: "vegetation", action: "reorder" },
  );
  assert.equal(documentContext.activeElement.dataset.layerKey, "vegetation");
  assert.equal(documentContext.activeElement.dataset.layerAction, "reorder");

  view.setStatus("Soil moisture anomaly removed.");
  assert.equal(
    documentContext.querySelector("#raster-layer-stack-status").textContent,
    "Soil moisture anomaly removed.",
  );
  assert.equal(
    documentContext.querySelector("#raster-layer-stack-status")
      .classList.contains("visually-hidden"),
    false,
  );

  view.announceStatus("Vegetation index was added and is visible.");
  assert.equal(
    documentContext.querySelector("#raster-layer-stack-status").textContent,
    "Vegetation index was added and is visible.",
  );
  assert.equal(
    documentContext.querySelector("#raster-layer-stack-status")
      .classList.contains("visually-hidden"),
    true,
  );

  view.render([], null);
  assert.equal(documentContext.querySelector("#raster-layer-stack").hidden, true);
  assert.equal(list.children.length, 0);
  assert.equal(
    documentContext.activeElement,
    documentContext.querySelector("#raster-layer-stack-status"),
  );
});

test("sort is a repeatable one-time action, preserves focus and needs at least two layers", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const sort = doc.querySelector("#map-layers-sort");
  const choices = doc.querySelector("#map-layer-sort-choices");
  const received = [];
  view.bind({ onSort: order => { received.push(order); view.render(LAYERS, null); } });
  view.render([], null);
  assert.equal(sort.disabled, true);
  view.render([LAYERS[0]], null);
  assert.equal(sort.disabled, true);
  assert.equal(choices.disabled, true);
  view.render(LAYERS, null);
  assert.equal(sort.disabled, false);
  assert.equal(choices.disabled, false);
  sort.focus();
  for (const order of ["name-ascending", "name-descending", "visible-first", "layer-type", "layer-type"]) {
    choices.children.find(button => button.value === order).dispatchEvent(new Event("click"));
    assert.equal(doc.activeElement, sort);
  }
  assert.deepEqual(received, ["name-ascending", "name-descending", "visible-first", "layer-type", "layer-type"]);
  view.unbind();
  choices.children[0].dispatchEvent(new Event("click"));
  assert.equal(received.length, 5, "an unbound view does not sort");
});

test("bulk visibility actions track empty, mixed, all shown and all hidden states", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const show = doc.querySelector("#map-layers-show-all");
  const hide = doc.querySelector("#map-layers-hide-all");
  const intents = [];
  const shown = LAYERS.map(layer => ({ ...layer, visible: true }));
  view.bind({ onAllVisibility: visible => intents.push(visible) });
  view.render([], null);
  assert.equal(show.disabled, true);
  assert.equal(hide.disabled, true);
  assert.equal(doc.querySelector("#map-layer-visible-count").textContent, "0 of 0 visible");

  view.render(shown, null);
  assert.equal(show.disabled, true);
  assert.equal(hide.disabled, false);
  hide.focus();
  hide.dispatchEvent(new Event("click"));
  const hidden = LAYERS.map(layer => ({ ...layer, visible: false }));
  view.render(hidden, null);
  assert.equal(doc.querySelector("#map-layer-visible-count").textContent, `0 of ${hidden.length} visible`);
  assert.equal(show.disabled, false);
  assert.equal(hide.disabled, true);
  assert.equal(doc.activeElement, show);
  assert.ok(doc.querySelector("#raster-layer-list").children.every(
    row => !actionControl(row, "visibility").checked,
  ));

  show.dispatchEvent(new Event("click"));
  view.render(shown, null);
  assert.equal(doc.activeElement, hide);
  assert.ok(doc.querySelector("#raster-layer-list").children.every(
    row => actionControl(row, "visibility").checked,
  ));
  view.render([LAYERS[0], hidden[1]], null);
  assert.equal(show.disabled, false);
  assert.equal(hide.disabled, false);
  assert.deepEqual(intents, [false, true]);
  const menuHide = doc.querySelector("#map-menu-hide-all");
  const menuShow = doc.querySelector("#map-menu-show-all");
  assert.equal(menuHide.disabled, false);
  assert.equal(menuShow.disabled, false);
  menuHide.focus();
  menuHide.dispatchEvent(new Event("click"));
  view.render(hidden, null);
  assert.equal(doc.activeElement, menuShow);
  assert.equal(menuHide.disabled, true);
  assert.equal(hide.disabled, true);
  view.unbind();
  show.dispatchEvent(new Event("click"));
  assert.deepEqual(intents, [false, true, false], "Destroyed views stop forwarding intent");
});

test("Undo removal replaces the final layer and reports busy and retry states", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  let undos = 0;
  view.bind({ onUndoRemove: () => { undos++; } });
  view.render([LAYERS[0]], null);
  const removal = { snapshot: { ...LAYERS[0], label: "Field notes" }, cardIndex: 0, error: null };
  view.showRemovals([removal], null);
  view.render([], null);
  assert.equal(doc.querySelector("#raster-layer-stack").hidden, false);
  const list = doc.querySelector("#raster-layer-list");
  const card = list.children[0];
  const button = actionControl(card, "undo-removal");
  assert.equal(subtreeText(button), "Undo");
  assert.equal(button.getAttribute("aria-label"), "Undo removal of Field notes");
  assert.equal(card.querySelector(".map-layer-kind").textContent, "Removed from map · 4 seconds to undo");
  assert.doesNotMatch(subtreeText(card), /private copy/);
  view.showRemovals([removal], removal);
  assert.equal(button.disabled, true);
  assert.equal(subtreeText(button), "Restoring…");
  removal.error = "Device storage is full";
  view.showRemovals([removal], null);
  assert.equal(button.disabled, false);
  assert.equal(subtreeText(button), "Undo");
  assert.equal(button.querySelector("svg")?.getAttribute("aria-hidden"), "true",
    "the retry action retains the decorative Undo arrow");
  assert.match(card.querySelector(".raster-layer-error").textContent, /Device storage is full/);
  button.dispatchEvent(new Event("click"));
  view.showRemovals([], null);
  assert.equal(list.children.length, 0);
  assert.equal(doc.querySelector("#raster-layer-stack").hidden, true);
  assert.equal(undos, 1);
});

test("the footer offers one timed Undo and restores a scrolled stack after a batch", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const layers = [{...LAYERS[0], sourceOrigin: "privatePin"}, {...LAYERS[1], sourceOrigin: "sharedPin"}, LAYERS[2]];
  view.render(layers, null);
  const list = doc.querySelector("#raster-layer-list");
  const removeTitle = doc.querySelector("#map-layers-remove").title;
  actionControl(list.children[0], "name").dispatchEvent(new Event("click"));
  assert.equal(doc.querySelector("#map-layers-remove").title, removeTitle);
  actionControl(list.children[1], "name").dispatchEvent(new Event("click"));
  assert.equal(doc.querySelector("#map-layers-remove").getAttribute("aria-description"), null);
  const scroll = doc.layerScrollContainer;
  Object.assign(scroll, {scrollTop: 48, scrollHeight: 144, clientHeight: 96});
  doc.querySelector("#map-layers-remove").focus();
  const batch = {snapshot: layers[1], slots: layers.map(snapshot => ({snapshot})),
      batch:true, label:"3 layers", cardIndex:0, error:null};
  view.showRemovals([batch], null, batch);
  assert.equal(list.style.minHeight, "144px");
  view.render([], null);
  assert.equal(list.children.length, 1);
  assert.equal(doc.activeElement.dataset.layerAction, "undo-removal");
  assert.equal(subtreeText(doc.activeElement), "Undo (4 s)");
  assert.doesNotMatch(subtreeText(list), /private copy/);
  assert.equal(doc.activeElement.getAttribute("aria-description"), null);
  const notice = doc.querySelector("#data-removal").querySelector("span");
  assert.equal(notice.textContent, "Removed 3 layers · Undo within 4 seconds");
  batch.slots.shift();
  batch.label = "2 layers";
  view.showRemovals([batch], null, batch);
  assert.equal(doc.activeElement.getAttribute("aria-label"), "Undo removal of 2 layers");
  assert.equal(notice.textContent, "Removed 2 layers · Undo within 4 seconds");
  scroll.scrollTop = 0;
  view.showRemovals([batch], batch, batch);
  view.render(LAYERS, null);
  view.showRemovals([], batch);
  view.render(LAYERS, null, {key: LAYERS[1].key, action:"remove"});
  assert.equal(scroll.scrollTop, 48);
  assert.ok(doc.activeElement === actionControl(list.children[1], "name"));
});

test("Undo stays in each removed card at its original height across rerenders and subsequent removals", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const dismissals = [];
  view.bind({ onDismissRemoval: removal => dismissals.push(removal) });
  const list = doc.querySelector("#raster-layer-list");
  view.render(LAYERS, null);
  const firstRow = list.children[0];
  const originalCard = list.children[1];
  const originalHeight = originalCard.getBoundingClientRect().height;
  const middle = { snapshot: LAYERS[1], cardIndex: 1, error: null };
  actionControl(originalCard, "remove").focus();
  view.showRemovals([middle], null);
  assert.equal(list.children[0], firstRow, "changing a single card preserves neighboring controls");
  view.render([LAYERS[0], LAYERS[2]], null);
  assert.ok(list.children[1] === originalCard, "the removed layer keeps its own card");
  assert.equal(list.children[1].style.height, `${originalHeight}px`);
  assert.equal(list.children.length, 3);
  const undo = actionControl(originalCard, "undo-removal");
  assert.equal(doc.activeElement?.dataset.layerAction, "undo-removal",
    "keyboard removal leaves focus on this row's Undo");
  const dismiss = actionControl(originalCard, "dismiss-removal");
  assert.equal(dismiss.textContent, "×");
  assert.equal(dismiss.getAttribute("aria-label"), "Dismiss Undo for " + LAYERS[1].label);
  assert.ok(undo.parentElement.children.at(-2) === undo && undo.parentElement.children.at(-1) === dismiss,
    "Undo sits immediately before the trailing ×");
  view.render([LAYERS[0], LAYERS[2]], null);
  assert.equal(list.children[1], originalCard);
  assert.equal(doc.activeElement, undo);
  const first = { snapshot: LAYERS[0], cardIndex: 0, error: null };
  view.showRemovals([first, middle], null);
  view.render([LAYERS[2]], null);
  assert.equal(list.children.length, 3);
  assert.equal(list.children[1], originalCard);
  actionControl(originalCard, "dismiss-removal").dispatchEvent(new Event("click"));
  assert.deepEqual(dismissals, [middle]);
  view.showRemovals([first], null);
  assert.equal(list.children.length, 2);
  assert.ok(doc.activeElement === actionControl(list.children[1], "name"),
    "dismissal returns to the surviving neighbor for name navigation");
  assert.equal(doc.querySelector("#raster-layer-stack").hidden, false);
});

test("Add data Undo follows the latest removal even when a same-named view sorts earlier", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc), restored = [];
  const bottom = {...LAYERS[0], key: "copy-bottom"}, top = {...bottom, key: "copy-top", sourceOrigin: "privatePin"};
  const first = {snapshot: bottom, cardIndex: 1, error: null};
  const latest = {snapshot: top, cardIndex: 0, error: null};
  view.bind({onUndoRemove: (removal, options) => restored.push([removal.snapshot.key, options])});
  view.render([top, bottom], null);
  const notice = doc.querySelector("#data-removal"), undo = notice.querySelector("button");
  view.showRemovals([first], null, first);
  view.render([top], null);
  view.showRemovals([latest, first], null, latest);
  view.render([], null);
  assert.equal(notice.hidden, false);
  assert.equal(notice.querySelector("span").textContent, "Removed " + top.label + " · Undo within 4 seconds");
  assert.equal(undo.getAttribute("aria-label"), "Undo removal of " + top.label);
  undo.focus();
  undo.dispatchEvent(new Event("click"));
  view.showRemovals([latest, first], latest, latest);
  assert.equal(undo.getAttribute("aria-disabled"), "true");
  assert.equal(undo.disabled, false, "Undo stays keyboard-focused while the source restores");
  undo.dispatchEvent(new Event("click"));
  assert.equal(restored.length, 1);
  view.showRemovals([first], null, first);
  assert.equal(undo.getAttribute("aria-disabled"), "false");
  assert.ok(doc.activeElement === undo);
  undo.dispatchEvent(new Event("click"));
  view.showRemovals([], null);
  assert.deepEqual(restored, [[top.key, {focusRestoredLayer: false}], [bottom.key, {focusRestoredLayer: false}]]);
  assert.equal(notice.hidden, true);
  assert.ok(doc.activeElement === doc.querySelector("#toggle-catalog-workspace"));

  view.showRemovals([first], null, first);
  undo.focus();
  view.showRemovals([first], first, first);
  doc.querySelector("#map-layers-sort").focus();
  view.showRemovals([], null);
  assert.ok(doc.activeElement === doc.querySelector("#map-layers-sort"), "a user who moves during restoration keeps focus");
});

test("a confirmed addition scrolls into view across redraws without moving focus or marking another layer", t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const search = doc.querySelector("#toggle-catalog-workspace");
  search.focus();
  view.render(LAYERS, LAYERS[0].key);
  view.markAdded(LAYERS[1].key);
  assert.deepEqual(view.list.children[1].scrollOptions, {block: "nearest"});
  assert.ok(doc.activeElement === search);
  view.render(LAYERS, LAYERS[0].key);
  assert.ok(view.list.children[1].classList.contains("is-just-added"));
  view.markAdded(LAYERS[0].key);
  assert.ok(!view.list.children[1].classList.contains("is-just-added"));
  assert.ok(view.list.children[0].classList.contains("is-just-added"));
  t.mock.timers.tick(6200);
  assert.ok(!view.list.children[0].classList.contains("is-just-added"));
});

test("revealing one same-named temporal view focuses its retained row without changing visibility or order", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const original = {...LAYERS[0], label: "Rainfall"}, copy = {...original, key: "rain-copy-2020", visible: false};
  view.render([original, copy], original.key);
  const [first, second] = view.list.children;
  const search = doc.querySelector("#find-map-layer");
  const visibleOnly = doc.querySelector("#visible-layers-only");
  actionControl(first, "name").dispatchEvent(new Event("click"));
  actionControl(second, "name").dispatchEvent(interactionEvent("click", {ctrlKey: true}));
  assert.equal(actionControl(second, "name").getAttribute("aria-pressed"), "true");
  search.value = " RAIN ";
  search.dispatchEvent(new Event("input"));
  visibleOnly.dispatchEvent(new Event("click"));
  assert.equal(second.hidden, true);
  view.revealLayer(copy.key);
  assert.equal(second.hidden, false);
  assert.equal(search.value, " RAIN ");
  assert.equal(visibleOnly.getAttribute("aria-pressed"), "false");
  assert.equal(actionControl(first, "name").getAttribute("aria-pressed"), "true");
  assert.equal(actionControl(second, "name").getAttribute("aria-pressed"), "false");
  assert.ok(doc.activeElement === actionControl(second, "reorder"));
  assert.deepEqual(doc.activeElement.lastFocusOptions, {preventScroll: true});
  assert.deepEqual(second.scrollOptions, {block: "nearest"});
  assert.equal(first.scrollOptions, undefined);
  assert.deepEqual(view.list.children.map(row => row.dataset.layerKey), [original.key, copy.key]);
  assert.equal(actionControl(second, "visibility").checked, false);
  assert.equal(actionControl(second, "details").getAttribute("aria-expanded"), "false");
  search.value = "Snow";
  search.dispatchEvent(new Event("input"));
  visibleOnly.dispatchEvent(new Event("click"));
  view.revealLayer(original.key, true);
  assert.equal(search.value, "");
  assert.equal(visibleOnly.getAttribute("aria-pressed"), "true");
  assert.equal(first.hidden, false);
  assert.equal(second.hidden, true);
  assert.ok(doc.activeElement === actionControl(first, "reorder"));
  assert.equal(actionControl(first, "details").getAttribute("aria-expanded"), "true");
  search.value = "Snow";
  search.dispatchEvent(new Event("input"));
  view.revealLayer(copy.key);
  assert.equal(search.value, "");
  assert.equal(visibleOnly.getAttribute("aria-pressed"), "false");
  assert.equal(second.hidden, false);
  assert.ok(doc.activeElement === actionControl(second, "reorder"));
  view.render([original], original.key);
  search.value = "Snow";
  search.dispatchEvent(new Event("input"));
  visibleOnly.dispatchEvent(new Event("click"));
  const survivingFocus = doc.activeElement;
  view.revealLayer(copy.key);
  assert.equal(search.value, "Snow");
  assert.equal(visibleOnly.getAttribute("aria-pressed"), "true");
  assert.ok(doc.activeElement === survivingFocus);
});

test("a tap leaves order intact and keyboard moves only the chosen duplicate", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc), moves = [];
  const copy = {...LAYERS[0], key: "duplicate-view", visible: false};
  const layers = [LAYERS[0], LAYERS[1], copy];
  view.bind({onReorder: (key, position) => {
    moves.push([key, position]);
    const previous = layers.findIndex(layer => layer.key === key);
    layers.splice(position, 0, layers.splice(previous, 1)[0]);
    view.render(layers, key);
  }});
  view.render(layers, null);
  const row = view.list.children[2], grip = actionControl(row, "reorder");
  grip.dispatchEvent(interactionEvent("pointerdown", {pointerId: 4, button: 0}));
  grip.dispatchEvent(interactionEvent("pointerup", {pointerId: 4}));
  assert.ok(!row.querySelector(".layer-position select"));
  assert.deepEqual(moves, []);
  grip.focus();
  for (const key of [" ", "ArrowUp", "ArrowUp", " "]) {
    actionControl(view.list.children[layers.indexOf(copy)], "reorder").dispatchEvent(interactionEvent("keydown", {key}));
  }
  assert.deepEqual(moves, [[copy.key, 1], [copy.key, 0]]);
  assert.deepEqual(view.list.children.map(entry => entry.dataset.layerKey), [copy.key, LAYERS[0].key, LAYERS[1].key]);
  assert.ok(doc.activeElement === actionControl(view.list.children[0], "reorder"));
});

test("pointer reorder ignores the Undo row when finding a real layer destination", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const moves = [];
  view.bind({ onReorder: (key, index) => moves.push([key, index]) });
  const removed = { ...LAYERS[0], key: "removed-bottom" };
  view.render([...LAYERS, removed], null);
  view.showRemovals([{ snapshot: removed, cardIndex: 3, error: null }], null);
  view.render(LAYERS, null);
  const rows = doc.querySelector("#raster-layer-list").children;
  const handle = actionControl(rows[0], "reorder");
  handle.dispatchEvent(interactionEvent("pointerdown", { pointerId: 9, button: 0, clientY: 10 }));
  handle.dispatchEvent(interactionEvent("pointermove", { pointerId: 9, clientY: 300 }));
  handle.dispatchEvent(interactionEvent("pointerup", { pointerId: 9 }));
  assert.deepEqual(moves, [[LAYERS[0].key, 2]], "placeholder must not produce an out-of-range layer index");
});


test("an owner-supplied details control replaces Info and retains focus", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const editButton = documentContext.createElement("button");
  editButton.textContent = "Edit";
  const layer = { ...LAYERS[0], detailsControl: editButton };
  view.render([layer], null);
  const list = documentContext.querySelector("#raster-layer-list");
  assert.ok(elementsByClass(list, "map-layer-details")[0].contains(editButton));
  actionControl(list.children[0], "info");
  assert.throws(() => actionControl(list.children[0], "source-info"), "Source action must not duplicate Edit");
  assert.ok(elementsByClass(list, "map-layer-details")[0].contains(actionControl(list.children[0], "menu-remove")));
  actionControl(list.children[0], "details").dispatchEvent(new Event("click"));
  editButton.focus();
  view.render([LAYERS[1], layer], null);
  assert.equal(documentContext.activeElement, editButton);
  assert.ok(elementsByClass(list, "map-layer-details")[1].contains(editButton));
});

test("layer types and owner style targets distinguish annotations without embedding their editor", () => {
    const doc = new FakeLayerStackDocument();
    const view = new MapLayerStackView(doc);
    const shared = { ...LAYERS[0], key: "shared", item: null, isCustom: true, datasetKind: "annotation",
        typeLabel: "Shared drawing", collaborativeDrawing: true };
    view.render([shared], null);
    const row = doc.querySelector("#raster-layer-list").children[0];
    assert.equal(row.querySelector(".map-layer-kind").textContent, "Polygons");
    assert.equal(row.querySelector(".map-layer-source").textContent, "Shared drawing");
    assert.equal(row.getAttribute("aria-label"), shared.label);
    assert.equal(actionControl(row, "style").getAttribute("aria-controls"), "layer-style-editor");
});

test("More preserves the drawing owner’s action and its keyboard focus", () => {
  const documentContext = new FakeLayerStackDocument();
  const view = new MapLayerStackView(documentContext);
  const primaryControl = documentContext.createElement("div");
  const draw = documentContext.createElement("button"); primaryControl.append(draw);
  const layer = { ...LAYERS[0], sourceName: LAYERS[0].label, attribution: "Shared by Maria · Watersheds", primaryControl };
  view.render([layer], null);
  const row = documentContext.querySelector("#raster-layer-list").children[0];
  const details = elementsByClass(row, "map-layer-details")[0];
  assert.equal(details.hidden, true);
  assert.doesNotMatch(subtreeText(details), /Shared by Maria/, "provenance belongs on the information page");
  actionControl(row, "details").dispatchEvent(new Event("click"));
  assert.ok(details.contains(primaryControl));
  draw.focus(); view.render([layer], null);
  assert.equal(documentContext.activeElement, draw);
});

test("drawing cards separate inline rename, geometry, polygon list and Download and retain focus", () => {
  const doc = new FakeLayerStackDocument();
  const view = new MapLayerStackView(doc);
  const intents = [];
  const drawing = new AnnotationModel().createLayer();
  const controls = new AnnotationLayerControls(doc, drawing, {
    open: () => intents.push("list"),
    exportGeoJSON: () => intents.push("download"),
    editGeometry: () => intents.push("geometry"), share() {}, filter() {},
  });
  const layer = {
    ...LAYERS[0], item: null, datasetKind: "annotation", capabilities: {},
    label: drawing.name, sourceName: drawing.name,
    detailsControl: controls.viewPolygons, primaryControl: controls.cardActions,
  };
  view.render([layer], null);
  const row = doc.querySelector("#raster-layer-list").children[0];
  actionControl(row, "details").dispatchEvent(new Event("click"));
  const commands = elementsByClass(row, "secondary-button");
  const command = label => commands.find(button => button.textContent === label);
  assert.equal(command("Edit"), undefined);
  assert.ok(actionControl(row, "menu-rename"));
  assert.equal(elementsByClass(controls.root, "annotation-field").some(
    field => field.querySelector("input")?.type === "text",
  ), false);
  const download = command("Download");
  for (const label of ["View polygons", "Edit geometry", "Download"]) {
    assert.equal(command(label).getAttribute("aria-label"), `${label}: ${drawing.name}`);
  }
  command("View polygons").dispatchEvent(new Event("click"));
  command("Edit geometry").dispatchEvent(new Event("click"));
  assert.equal(download.getAttribute("aria-haspopup"), "dialog");
  assert.equal(elementsByClass(controls.root, "secondary-button").some(
    button => /Download|Export GeoJSON/.test(button.textContent),
  ), false);

  download.focus();
  download.dispatchEvent(new Event("click"));
  assert.deepEqual(intents, ["list", "geometry", "download"]);
  view.render([{ ...layer, typeLabel: "Shared layer" }], null);
  assert.equal(doc.activeElement, download);
});

test("both legend presentations share all colors, selection, ordering and disclosure state", async () => {
  const { OnMapLegend } = await import("../../src/map-layers/on-map-legend.js");
  const doc = new FakeLayerStackDocument(), toggleButton = doc.createElement("button");
  toggleButton.closest = () => { throw new Error("Legend must not inspect shell menu state"); };
  let changes = 0, removed = false, restoreRequests = 0;
  const map = { getContainer: () => ({ ownerDocument: doc }), getSize: () => ({ x: 800, y: 720 }), on() {}, off() {} };
  const leaflet = { DomEvent: { disableClickPropagation() {}, disableScrollPropagation() {} },
    control: () => ({ addTo() {}, remove() { removed = true; } }) };
  let layers = LAYERS.map(layer => ({ ...layer, visible: true }));
  layers[0].label = "<b>Literal layer name</b>";
  layers[0].legend = { ...layers[0].legend, labels: [0.013103712815791368, 12345.678, 0.000012345] };
  const view = new MapLayerStackView(doc);
  const setIncluded = (key, included) => {
    layers = layers.map(layer => layer.key === key ? { ...layer, legendIncluded: included } : layer);
    view.render(layers, null);
    legend.update(layers);
  };
  view.bind({ onLegendInclusion: setIncluded });
  const legend = new OnMapLegend(leaflet, map, { toggleButton, onInclusion: setIncluded,
    onChange: () => changes++, onRestoreRequested: () => restoreRequests++ });
  view.render(layers, null);
  legend.update(layers);
  assert.equal(legend.contents.children.length, layers.length);
  assert.equal(legend.contents.children[0].children[0].textContent, layers[0].label);
  const values = elementsByClass(legend.contents.children[0], "map-layer-legend-values")[0];
  assert.deepEqual(values.children.map(value => value.children[1].textContent), ["0.0131", "1.235e+4", "1.234e-5"]);
  assert.equal(values.children[0].children[1].title, "0.013103712815791368");
  const input = legend.choices.children[0].children[0];
  input.focus(); input.checked = false; input.dispatchEvent(new Event("change"));
  assert.equal(legend.contents.children.length, layers.length - 1);
  assert.equal(doc.activeElement, legend.choices.children[0].children[0]);
  const row = doc.querySelector("#raster-layer-list").children[0];
  const inclusion = actionControl(row, "legend-inclusion");
  assert.equal(inclusion.checked, false);
  inclusion.checked = true; inclusion.dispatchEvent(new Event("change"));
  assert.equal(legend.contents.children.length, layers.length);
  layers.reverse(); layers[0].visible = false;
  legend.update(layers);
  assert.equal(legend.choices.children.length, layers.length);
  assert.equal(legend.contents.children[0].children[0].textContent, layers[1].label);
  legend.collapse.dispatchEvent(new Event("click"));
  assert.equal(legend.body.hidden, true);
  assert.equal(legend.collapse.getAttribute("aria-expanded"), "false");
  legend.root.children[0].children[1].dispatchEvent(new Event("click"));
  assert.equal(legend.root.hidden, true);
  assert.equal(toggleButton.textContent, "Show legend");
  assert.equal(restoreRequests, 1, "restore presentation is requested through composition");
  assert.equal(doc.activeElement, toggleButton);
  toggleButton.dispatchEvent(new Event("click"));
  assert.equal(legend.root.hidden, false);
  assert.equal(legend.body.hidden, true, "restoring does not discard collapse preference");
  legend.restore({ visible: false, collapsed: false });
  assert.deepEqual(legend.snapshot(), { visible: false, collapsed: false });
  assert.equal(changes, 3);
  const symbol = { shape: "polygon", fill: "#aabbcc", fillOpacity: 0.6,
    stroke: "#123456", strokeOpacity: 0.8, strokeWidth: 2 };
  const fixed = { key: "pa", label: "PA Category II", visible: true, opacity: 0.5,
    legend: { kind: "fixed", label: "Polygon", symbol } };
  legend.update([fixed]);
  const fixedRow = legend.contents.children[0];
  assert.ok(fixedRow.classList.contains("on-map-legend-layer--fixed"));
  assert.equal(fixedRow.children.length, 2, "the symbol and layer name share one row");
  assert.equal(fixedRow.children[1].textContent, "PA Category II");
  assert.equal(elementsByClass(fixedRow, "map-layer-legend-field").length, 0);
  assert.equal(elementsByClass(fixedRow, "map-layer-legend-list").length, 0);
  const shape = elementsByClass(fixedRow, "map-layer-legend-swatch")[0].children[0].children[0];
  assert.equal(shape.getAttribute("fill"), "#aabbcc");
  assert.equal(shape.getAttribute("stroke"), "#123456");
  assert.equal(shape.getAttribute("fill-opacity"), "0.3");
  legend.update([{ ...fixed, legend: { kind: "categories", label: "Protection class",
    entries: [{ label: "II", symbol }, { label: "III", symbol: { ...symbol, fill: "#ddeeff" } }] } }]);
  const classifiedRow = legend.contents.children[0];
  assert.ok(!classifiedRow.classList.contains("on-map-legend-layer--fixed"));
  assert.equal(elementsByClass(classifiedRow, "map-layer-legend-field")[0].textContent, "Protection class");
  assert.equal(elementsByClass(classifiedRow, "map-layer-legend-swatch").length, 2);
  const placeholder = { ...LAYERS[0], visible: true,
    legend: { kind: "fixed", label: "Categorical legend is not available yet." } };
  view.render([placeholder], null);
  legend.update([placeholder]);
  const placeholderRow = legend.contents.children[0];
  assert.equal(placeholderRow.tagName, "SECTION");
  assert.equal(placeholderRow.children[0].textContent, placeholder.label);
  assert.equal(legend.choices.children.length, 1);
  for (const presentation of [placeholderRow, doc.querySelector("#raster-layer-list").children[0]]) {
    assert.equal(elementsByClass(presentation, "map-layer-legend-field")[0].textContent,
      "Categorical legend is not available yet.");
    assert.equal(elementsByClass(presentation, "map-layer-legend-swatch").length, 0);
    assert.equal(elementsByClass(presentation, "map-layer-legend-gradient").length, 0);
  }
  legend.remove(); assert.equal(removed, true);
});

test("large neutral legends retain every entry in a bounded keyboard-accessible region", async () => {
  const { OnMapLegend } = await import("../../src/map-layers/on-map-legend.js");
  const doc = new FakeLayerStackDocument();
  const toggleButton = doc.createElement("button");
  const more = doc.createElement("details");
  toggleButton.closest = () => more;
  let size = { x: 390, y: 640 };
  const listeners = new Map();
  const map = {
    getContainer: () => ({ ownerDocument: doc }), getSize: () => size,
    on: (name, handler) => listeners.set(name, handler),
    off: (name, handler) => { if (listeners.get(name) === handler) listeners.delete(name); },
  };
  const leaflet = { DomEvent: { disableClickPropagation() {}, disableScrollPropagation() {} },
    control: () => ({ addTo() {}, remove() {} }) };
  const entries = Array.from({ length: 256 }, (_, index) => ({
    label: `${index === 255 ? "L".repeat(128) : `Category ${index}`} (${index - 128})`,
    symbol: { shape: "polygon", fill: "#228b22", fillOpacity: index === 0 ? 0 : 0.5,
      stroke: "#000000", strokeOpacity: 0, strokeWidth: 0 },
  }));
  entries.push({ label: "Unmapped", symbol: { ...entries[1].symbol, fill: "#808080" } });
  const layer = { ...LAYERS[0], visible: true, opacity: 0.4,
    legend: { kind: "categories", label: "Categories", entries } };
  const original = structuredClone(layer);
  const legend = new OnMapLegend(leaflet, map, {
    toggleButton, onInclusion() {}, onChange() {},
  });
  const view = new MapLayerStackView(doc);
  view.render([layer], null);
  legend.update([layer]);
  legend.contents.children[0].offsetHeight = 8000;
  listeners.get("resize")();

  assert.equal(legend.body.tabIndex, 0);
  assert.equal(legend.body.getAttribute("role"), "region");
  assert.equal(legend.body.getAttribute("aria-label"), "Legend entries and layer choices");
  assert.equal(legend.root.style.marginTop, "max(calc(var(--map-tools-top-offset, 0px) + var(--map-tools-height, 0px) + 10px), var(--map-controls-top-clearance, 0px))");
  assert.equal(legend.root.style.maxHeight, "max(0px, calc(620px - max(calc(var(--map-tools-top-offset, 0px) + var(--map-tools-height, 0px) + 10px), var(--map-controls-top-clearance, 0px))))");
  assert.ok(parseFloat(legend.root.style.width) < size.x);
  assert.equal(legend.contents.style.columnCount, "1", "one long layer does not create empty columns");
  for (const presentation of [legend.contents, doc.querySelector("#raster-layer-list")]) {
    const list = elementsByClass(presentation, "map-layer-legend-list")[0];
    assert.equal(list.children.length, 257);
    assert.deepEqual(list.children.map(row => row.children[1].textContent), entries.map(entry => entry.label));
    assert.ok(list.children[255].children[1].textContent.endsWith("(127)"));
    const swatches = elementsByClass(list, "map-layer-legend-swatch");
    assert.equal(swatches[0].children[0].children[0].getAttribute("fill-opacity"), "0");
    assert.equal(swatches[1].children[0].children[0].getAttribute("fill-opacity"), "0.2");
    assert.ok(list.children.every(row => row.style.opacity === undefined && row.children[1].style.opacity === undefined));
  }
  const body = legend.body;
  body.focus();
  body.scrollTop = 3000;
  legend.update([{ ...layer, opacity: 0.8 }]);
  assert.equal(legend.body, body);
  assert.equal(doc.activeElement, body);
  assert.equal(body.scrollTop, 3000);
  assert.deepEqual(layer, original, "presentation does not mutate the supplied legend");

  size = { x: 1400, y: 900 };
  legend.update([layer, { ...layer, key: "second" }, { ...layer, key: "third" }]);
  assert.equal(legend.contents.children.length, 1, "identical 256-category tables appear once");
  assert.equal(elementsByClass(legend.contents, "map-layer-legend-list")[0].children.length, 257);
  legend.update([layer,
    { ...layer, key: "second", legend: { ...layer.legend, label: "Second classification" } },
    { ...layer, key: "third", legend: { ...layer.legend, label: "Third classification" } },
  ]);
  for (const section of legend.contents.children) section.offsetHeight = 600;
  listeners.get("resize")();
  assert.equal(legend.contents.style.columnCount, "3", "separate layers keep the existing multi-column layout");
  assert.equal(legend.root.style.marginTop, "max(10px, var(--map-controls-top-clearance, 0px))");
  assert.equal(legend.root.style.maxHeight, "max(0px, calc(880px - max(10px, var(--map-controls-top-clearance, 0px))))");
  legend.collapse.dispatchEvent(new Event("click"));
  assert.equal(legend.body.hidden, true);
  assert.equal(legend.root.style.width, "auto");
  legend.collapse.dispatchEvent(new Event("click"));
  assert.equal(legend.body.hidden, false);
  assert.equal(legend.contents.style.columnCount, "3");
  size = { x: 390, y: 360 };
  listeners.get("resize")();
  assert.equal(legend.contents.style.columnCount, "1");
  assert.equal(legend.root.style.marginTop, "max(calc(var(--map-tools-top-offset, 0px) + var(--map-tools-height, 0px) + 10px), var(--map-controls-top-clearance, 0px))");
  assert.equal(legend.root.style.maxHeight, "max(0px, calc(340px - max(calc(var(--map-tools-top-offset, 0px) + var(--map-tools-height, 0px) + 10px), var(--map-controls-top-clearance, 0px))))");
  legend.update([{ ...layer, legendIncluded: false }]);
  assert.equal(legend.choices.children.length, 1);
  assert.equal(legend.choices.children[0].children[0].checked, false);
  assert.equal(elementsByClass(legend.contents, "map-layer-legend-list").length, 0);
  legend.remove();
  assert.equal(listeners.has("resize"), false);
});

/**
 * Attach the real on-map view to the existing neutral DOM and Leaflet fakes.
 * @param {(key:string,included:boolean)=>void} [onInclusion] Per-layer inclusion callback.
 * @return {Promise<{doc:FakeLayerStackDocument,legend:import('../../src/map-layers/on-map-legend.js').OnMapLegend}>} View and owning document.
 */
async function categoricalMapLegendFixture(onInclusion = () => {}) {
  const { OnMapLegend } = await import("../../src/map-layers/on-map-legend.js");
  const doc = new FakeLayerStackDocument();
  const toggleButton = doc.createElement("button");
  toggleButton.closest = () => doc.createElement("details");
  const map = { getContainer: () => ({ ownerDocument: doc }), getSize: () => ({ x: 1200, y: 800 }), on() {}, off() {} };
  const leaflet = { DomEvent: { disableClickPropagation() {}, disableScrollPropagation() {} },
    control: () => ({ addTo() {}, remove() {} }) };
  return { doc, legend: new OnMapLegend(leaflet, map, { toggleButton, onInclusion, onChange() {} }) };
}

/**
 * Build a neutral ordered category table with transparent and fallback entries.
 * @param {string} key Layer identity.
 * @return {import('../../src/map-layers/on-map-legend.js').LegendLayer} Visible layer presentation.
 */
function categoricalLegendLayer(key) {
  const symbol = { shape: "polygon", fill: "#228b22", fillOpacity: 0.5,
    stroke: "#000000", strokeOpacity: 0, strokeWidth: 0 };
  return { key, label: key, visible: true, opacity: 0.4,
    legend: { kind: "categories", label: "Categories", entries: [
      { label: "Forest (41)", symbol },
      { label: "Water (-1)", symbol: { ...symbol, fill: "#2166ac", fillOpacity: 0 } },
      { label: "Unmapped", symbol: { ...symbol, fill: "#808080", fillOpacity: 1 } },
    ] } };
}

test("identical nonadjacent category legends share one table and literal member names in map order", async () => {
  const { doc, legend } = await categoricalMapLegendFixture();
  const first = categoricalLegendLayer("first");
  first.label = "<b>First forest</b>";
  const copy = structuredClone(first);
  copy.key = "copy";
  copy.label = "Second forest";
  copy.opacity = 1;
  copy.effectiveOpacity = 0.4;
  copy.legend.entries = copy.legend.entries.map(({ label, symbol }) => ({
    symbol: Object.fromEntries(Object.entries(symbol).reverse()), label,
  }));
  copy.legend.description = "Owner metadata does not change the displayed category table";
  const distinct = categoricalLegendLayer("distinct");
  distinct.legend.entries[0].label = "Woodland (41)";
  const layers = [first, distinct, copy];
  const original = structuredClone(layers);
  legend.update(layers);
  assert.equal(legend.contents.children.length, 2);
  const shared = legend.contents.children[0];
  assert.equal(shared.children[0].textContent, "Categories");
  const members = elementsByClass(shared, "on-map-legend-members")[0];
  assert.equal(members.children[0].textContent, "2 layers");
  assert.deepEqual(members.children[1].children.map(name => name.textContent), [first.label, copy.label]);
  assert.equal(elementsByClass(shared, "map-layer-legend-list").length, 1);
  const list = elementsByClass(shared, "map-layer-legend-list")[0];
  assert.deepEqual(list.children.map(row => row.children[1].textContent), ["Forest (41)", "Water (-1)", "Unmapped"]);
  assert.equal(elementsByClass(list, "map-layer-legend-swatch")[0].children[0].children[0].getAttribute("fill-opacity"), "0.2");
  assert.equal(elementsByClass(list, "map-layer-legend-swatch")[1].children[0].children[0].getAttribute("fill-opacity"), "0");
  assert.equal(legend.contents.children[1].children[0].textContent, "distinct");
  assert.deepEqual(legend.choices.children.map(choice => choice.children[0].dataset.legendKey), ["first", "distinct", "copy"]);
  const view = new MapLayerStackView(doc);
  view.render(layers.map(layer => ({ ...LAYERS[0], ...layer })), null);
  assert.equal(elementsByClass(doc.querySelector("#raster-layer-list"), "map-layer-legend-list").length, 3,
    "layer-list legends remain individual");
  assert.deepEqual(layers, original);
});

test("category legend matching preserves each displayed style difference and other legend kinds", async t => {
  const { legend } = await categoricalMapLegendFixture();
  const first = categoricalLegendLayer("first");
  const variants = [
    ["caption", layer => { layer.legend.label = "Biome"; }],
    ["label", layer => { layer.legend.entries[0].label = "Woodland (41)"; }],
    ["code", layer => { layer.legend.entries[0].label = "Forest (42)"; }],
    ["row order", layer => { layer.legend.entries.reverse(); }],
    ["color", layer => { layer.legend.entries[0].symbol.fill = "#00aa00"; }],
    ["category opacity", layer => { layer.legend.entries[0].symbol.fillOpacity = 0.6; }],
    ["Unmapped color", layer => { layer.legend.entries[2].symbol.fill = "#ff0000"; }],
    ["Unmapped opacity", layer => { layer.legend.entries[2].symbol.fillOpacity = 0; }],
    ["layer opacity", layer => { layer.opacity = 0.5; }],
    ["effective opacity", layer => { layer.effectiveOpacity = 0.5; }],
    ["shape", layer => { layer.legend.entries[0].symbol.shape = "line"; }],
    ["stroke color", layer => { layer.legend.entries[0].symbol.stroke = "#ffffff"; }],
    ["stroke opacity", layer => { layer.legend.entries[0].symbol.strokeOpacity = 1; }],
    ["stroke width", layer => { layer.legend.entries[0].symbol.strokeWidth = 2; }],
  ];
  for (const [name, change] of variants) {
    await t.test(name, () => {
      const changed = structuredClone(first);
      changed.key = "changed";
      change(changed);
      legend.update([first, changed]);
      assert.equal(legend.contents.children.length, 2);
      assert.equal(elementsByClass(legend.contents, "on-map-legend-members").length, 0);
      legend.update([first, { ...first, key: "changed" }]);
      assert.equal(legend.contents.children.length, 1, "restoring a matching style merges the sections");
    });
  }
  await t.test("point size", () => {
    const point = structuredClone(first);
    point.legend.entries[0].symbol.shape = "point";
    point.legend.entries[0].symbol.pointSize = 6;
    const changed = structuredClone(point);
    changed.key = "changed";
    changed.legend.entries[0].symbol.pointSize = 10;
    legend.update([point, changed]);
    assert.equal(legend.contents.children.length, 2, "distinct point diameters are separate symbols");
  });
  for (const kind of ["fixed", "gradient", "graduated"]) {
    const other = { ...first, legend: kind === "gradient"
      ? { kind, label: "Value", gradient: "linear-gradient(red,blue)", labels: [0, 5, 10] }
      : { ...first.legend, kind } };
    legend.update([other, { ...other, key: "second" }]);
    assert.equal(legend.contents.children.length, 2, kind + " legends retain separate sections");
  }
});

test("shared category members retain independent inclusion, visibility, disclosure and focus", async () => {
  const inclusions = [];
  const { doc, legend } = await categoricalMapLegendFixture((key, included) => {
    inclusions.push([key, included]);
    layers = layers.map(layer => layer.key === key ? { ...layer, legendIncluded: included } : layer);
    legend.update(layers);
  });
  let layers = [categoricalLegendLayer("first"), categoricalLegendLayer("second"), categoricalLegendLayer("third")];
  legend.update(layers);
  const members = elementsByClass(legend.contents, "on-map-legend-members")[0];
  members.open = true;
  members.children[0].focus();
  const body = legend.body;
  body.scrollTop = 70;
  layers = [layers[2], { ...layers[1], label: "Renamed second" }, layers[0]];
  legend.update(layers);
  const reordered = elementsByClass(legend.contents, "on-map-legend-members")[0];
  assert.equal(reordered.open, true);
  assert.deepEqual(reordered.children[1].children.map(name => name.textContent), ["third", "Renamed second", "first"]);
  assert.equal(doc.activeElement, reordered.children[0]);
  assert.equal(body.scrollTop, 70);
  assert.deepEqual(doc.activeElement.lastFocusOptions, { preventScroll: true });
  const checkbox = legend.choices.children[0].children[0];
  checkbox.focus(); checkbox.checked = false; checkbox.dispatchEvent(new Event("change"));
  assert.deepEqual(inclusions, [["third", false]]);
  assert.equal(doc.activeElement, legend.choices.children[0].children[0]);
  assert.equal(legend.choices.children.length, 3);
  assert.equal(elementsByClass(legend.contents, "on-map-legend-members")[0].children[0].textContent, "2 layers");
  layers = layers.map(layer => layer.key === "second" ? { ...layer, visible: false } : layer);
  legend.update(layers);
  assert.equal(legend.contents.children.length, 1);
  assert.equal(legend.contents.children[0].children[0].textContent, "first");
  assert.equal(elementsByClass(legend.contents, "on-map-legend-members").length, 0);
  assert.equal(legend.choices.children[1].children[1].textContent, "Renamed second (hidden on map)");
  layers = layers.map(layer => ({ ...layer, visible: true, legendIncluded: true }));
  legend.update(layers);
  elementsByClass(legend.contents, "on-map-legend-members")[0].children[0].focus();
  legend.update([layers[0]]);
  assert.equal(doc.activeElement, body, "a removed shared heading returns focus to the retained scroll region");
  legend.update(layers.map(layer => ({ ...layer, visible: false })));
  assert.equal(elementsByClass(legend.contents, "map-layer-legend-list").length, 0);
  assert.equal(legend.choices.children.length, 3);
});


test("opacity-only rendering retains controls, rename text, disclosures and scroll with constant row work", t => {
  const measurements = [];
  for (const size of [1, 10, 50, 100]) {
    const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
    let layers = Array.from({ length: size }, (_, index) => ({ ...LAYERS[0], key: `layer-${index}`, label: `Layer ${index}` }));
    view.render(layers, layers[0].key);
    const key = layers[0].key;
    actionControl(view.list.children.at(-1), "rename").dispatchEvent(new Event("click"));
    actionControl(view.list.children[0], "details").dispatchEvent(new Event("click"));
    assert.equal(actionControl(view.list.children[0], "legend").getAttribute("aria-expanded"), "true");
    const rename = view.renameEditor.input;
    rename.value = "Unfinished layer name";
    rename.focus();
    view.scrollContainer.scrollTop = 137;
    const rows = [...view.list.children];
    const controls = rows.map(row => ["visibility", "style", "rename", "legend-inclusion"].map(action => actionControl(row, action)));
    let elements = 0, listeners = 0;
    const createElement = doc.createElement.bind(doc);
    doc.createElement = tag => {
      elements++;
      const element = createElement(tag), addEventListener = element.addEventListener.bind(element);
      element.addEventListener = (...args) => { listeners++; return addEventListener(...args); };
      return element;
    };
    for (let index = 0; index < 20; index++) {
      layers = [{ ...layers[0], opacity: index / 20 }, ...layers.slice(1)];
      view.render(layers, key, null, key);
    }
    assert.deepEqual([...view.list.children], rows);
    for (let index = 0; index < rows.length; index++) {
      assert.deepEqual(["visibility", "style", "rename", "legend-inclusion"].map(action => actionControl(rows[index], action)), controls[index]);
    }
    assert.equal(view.renameEditor.input, rename);
    assert.equal(rename.value, "Unfinished layer name");
    assert.equal(doc.activeElement, rename);
    assert.equal(view.scrollContainer.scrollTop, 137);
    assert.equal(view.details.get(key).expanded, true);
    assert.equal(view.legends.get(key).expanded, true);
    const ramps = elementsByClass(rows[0], "map-layer-legend-gradient");
    assert.equal(ramps.length, 2);
    assert.ok(ramps.every(ramp => ramp.children[0].style.opacity === "0.95"));
    measurements.push({ layers: size, elements, listeners });
    assert.equal(listeners, 0, "decorative updates attach no interaction listeners");
    assert.equal(elements, measurements[0].elements, "work does not scale with unrelated rows");
    view.unbind();
  }
  t.diagnostic(JSON.stringify(measurements));
});

test("opacity-only rendering preserves legend controls for fixed, classified and locked presentation", () => {
  const doc = new FakeLayerStackDocument(), view = new MapLayerStackView(doc);
  const symbol = { shape: "polygon", fill: "#123456", fillOpacity: 0.4, stroke: "#654321", strokeOpacity: 0.8, strokeWidth: 2 };
  for (const legend of [{ kind: "fixed", label: "Sites", symbol }, { kind: "categories", label: "Risk", entries: [{ label: "High", symbol }] }]) {
    const layer = { ...LAYERS[0], legend }, key = layer.key;
    view.render([layer], key);
    const row = view.list.children[0], inclusion = actionControl(row, "legend-inclusion");
    inclusion.focus();
    for (const [opacity, effectiveOpacity, expected] of [[0, undefined, 0], [0.25, undefined, 0.25], [0.25, 1, 1]]) {
      view.render([{ ...layer, opacity, effectiveOpacity }], key, null, key);
      const shape = elementsByClass(row, "map-layer-legend-swatch")[0].children[0].children[0];
      assert.equal(shape.getAttribute("fill-opacity"), String(0.4 * expected));
      assert.equal(shape.getAttribute("stroke-opacity"), String(0.8 * expected));
      assert.equal(doc.activeElement, inclusion);
      assert.equal(actionControl(row, "legend-inclusion"), inclusion);
      if (legend.kind === "categories") assert.equal(elementsByClass(row, "map-layer-legend-palette")[0].children[0].style.opacity, String(0.4 * expected));
    }
  }
  view.unbind();
});

test("Lasso active follows the target through a reorder and restores source labels when panning", () => {
  const doc = new FakeLayerStackDocument(), changes = [];
  const view = new MapLayerStackView(doc, {onCurrentLayerChange: layer => changes.push(layer.key)});
  const layers = LAYERS.slice(0, 2).map(layer => ({...layer, datasetKind: "vector", sourceOrigin: "catalog"}));
  const keys = layers.map(layer => layer.key);
  view.render(layers, null);
  const list = doc.querySelector("#raster-layer-list");
  const counts = new Map([[keys[0], "28 points selected"]]);
  const source = actionControl(list.children[0], "name");
  const other = actionControl(list.children[1], "name");
  source.dispatchEvent(new Event("click"));
  view.setLassoTarget(keys[0], counts);
  assert.equal(list.children[0].querySelector(".map-layer-kind").textContent, "28 points selected");
  assert.equal(list.children[0].querySelector(".map-layer-source").textContent, "From catalog");
  assert.match(source.getAttribute("aria-description"), /Lasso active/);
  const picker = doc.createElement("select");
  picker.focus();
  view.setLassoTarget(keys[1], counts);
  assert.equal(doc.activeElement, picker, "The picker retains keyboard focus");
  assert.equal(view.currentLayerKey, keys[1]);
  assert.equal(other.getAttribute("aria-current"), "true");
  assert.equal(source.getAttribute("aria-current"), "false");
  assert.equal(source.getAttribute("aria-pressed"), "false");
  assert.equal(other.getAttribute("aria-pressed"), "false", "Changing the picker never selects a layer for removal");
  assert.equal(list.children[0].querySelector(".map-layer-kind").textContent, "28 points selected");
  assert.deepEqual(changes, [keys[0]], "Updating the current marker does not echo a second activation");
  source.dispatchEvent(new Event("click"));
  view.setLassoTarget(keys[0], counts);
  source.dispatchEvent(interactionEvent("keydown", {key:"ArrowDown"}));
  assert.equal(doc.activeElement, other);
  assert.deepEqual(changes, [keys[0], keys[0], keys[1]]);
  view.setLassoTarget(keys[1], counts);
  source.dispatchEvent(interactionEvent("click", {ctrlKey:true}));
  source.dispatchEvent(interactionEvent("click", {ctrlKey:true}));
  view.setLassoTarget(keys[0], counts);
  assert.equal(other.getAttribute("aria-pressed"), "true", "The last explicit removal choice survives a picker change");
  view.setLassoTarget(keys[1], counts);
  view.render([...layers].reverse(), null);
  assert.equal(list.children[0].classList.contains("is-lasso-target"), true);
  assert.match(actionControl(list.children[0], "name").getAttribute("aria-description"), /Lasso active/);
  view.setLassoTarget(null, counts);
  assert.equal(list.children[0].classList.contains("is-lasso-target"), false);
  assert.equal(list.children[1].querySelector(".map-layer-kind").textContent, "28 points selected",
    "A raster pauses the gesture while the saved set stays visible");
  view.render(layers, null);
  assert.equal(list.children[0].querySelector(".map-layer-kind").textContent, "28 points selected");
  view.setLassoTarget(null, new Map());
  assert.equal(elementsByClass(list.children[0], "map-layer-kind")[0].textContent, "Vector");
  assert.equal(list.children[0].querySelector(".map-layer-source").textContent, "From catalog");
});

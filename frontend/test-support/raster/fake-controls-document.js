/** Record the colors drawn to a palette canvas in screen order for comparison with the SVG key.
 * @return {{width:number,height:number,getContext:()=>Object,toDataURL:()=>string}} In-memory canvas whose image lists its pixels.
 */
export function createPaletteCanvas() {
    const pixels = [];
    const paint = {
        fillStyle: "",
        /** Record one cell of the key.
         * @param {number} x Column from the left.
         * @param {number} y Row from the top.
         * @return {void}
         */
        fillRect(x, y) { pixels[y * canvas.width + x] = this.fillStyle; },
    };
    const canvas = {width: 0, height: 0, getContext: () => paint, toDataURL: () => pixels.join(",")};
    return canvas;
}

/** Minimal DOM element used by focused raster-control adapter tests. */
export class FakeRasterControlElement extends EventTarget {
    /** Display the element as a native popover without moving focus. @return {void} */
    showPopover() { this.popoverOpen = true; }

    /** Dismiss the native popover without moving focus. @return {void} */
    hidePopover() { this.popoverOpen = false; }

    /** Check the native open state used by anchored popover controls.
     * @param {string} selector CSS pseudo-class or tag name.
     * @return {boolean} Whether this element currently matches.
     */
    matches(selector) {
        return selector === ":popover-open" ? Boolean(this.popoverOpen) : this.tagName === selector;
    }

    /**
     * Create an element with mutable DOM-like presentation state.
     *
     * @param {string} [type=""] Input type exposed to event handlers.
     */
    constructor(type = "", ownerDocument = null) {
        super();
        this.ownerDocument = ownerDocument;
        this.type = type;
        this.dataset = {};
        this.value = "";
        this.textContent = "";
        this.hidden = false;
        this.disabled = false;
        this.title = "";
        this.style = {
            /** Read an inline CSS custom property.
             * @param {string} name Property name. @return {string} Stored value or empty text.
             */
            getPropertyValue(name) { return this[name] ?? ""; },
            /** Set an inline CSS custom property.
             * @param {string} name Property name. @param {string} value CSS value. @return {void}
             */
            setProperty(name, value) { this[name] = value; },
        };
        this.children = [];
        this.attributes = new Map();
        this.classNames = [];
        this.scrollRequests = [];
        this.classList = {
            toggle: (className, force) => {
                const enabled = force ?? !this.classNames.includes(className);
                if (enabled) this.classList.add(className); else this.classList.remove(className);
                return enabled;
            },
            add: (className) => {
                if (!this.classNames.includes(className)) {
                    this.classNames.push(className);
                }
            },
            contains: (className) => this.classNames.includes(className),
            remove: (className) => {
                this.classNames = this.classNames.filter(
                    (candidate) => candidate !== className
                );
            },
        };
    }

    /** Read a number input as a browser would during editing.
     * @return {number} The input's numeric value, or NaN when empty.
     */
    get valueAsNumber() {
        return this.value === "" ? NaN : Number(this.value);
    }

    /** Set the displayed value of a numeric control.
     * @param {number} value Input value, or NaN to clear the field.
     */
    set valueAsNumber(value) {
        this.value = Number.isNaN(value) ? "" : String(value);
    }

    /** Open a modal dialog. @return {void} */
    showModal() { this.open = true; }

    /** Dismiss a dialog and notify its listeners. @return {void} */
    close() {
        this.open = false;
        this.dispatchEvent(new Event("close"));
    }

    /**
     * Append child elements.
     *
     * @param {...FakeRasterControlElement} children Elements to append.
     * @return {void}
     */
    append(...children) {
        for (const child of children) {
            if (typeof child === "string") {
                const text = this.ownerDocument.createElement("#text");
                text.textContent = child;
                this.appendChild(text);
            } else this.appendChild(child);
        }
    }

    /** Insert an SVG child for D3's DOM data join.
     * @param {FakeRasterControlElement} child Child to attach.
     * @param {FakeRasterControlElement|null} before Following sibling.
     * @return {FakeRasterControlElement} Attached child.
     */
    insertBefore(child, before) {
        child.remove();
        child.parentNode = this;
        const index = before == null ? this.children.length : this.children.indexOf(before);
        this.children.splice(index, 0, child);
        return child;
    }

    /** Append a child using the DOM method used by chart libraries.
     * @param {FakeRasterControlElement} child Child to attach.
     * @return {FakeRasterControlElement} Attached child.
     */
    appendChild(child) { return this.insertBefore(child, null); }

    /** Return the attached parent element for label-owned native controls.
     * @return {FakeRasterControlElement|null} Parent element, or null when detached.
     */
    get parentElement() { return this.parentNode ?? null; }

    /** @return {FakeRasterControlElement|null} First attached child, or null when empty. */
    get firstElementChild() { return this.children[0] ?? null; }

    /** Return the DOM name used to distinguish HTML elements from appended text.
     * @returns {string} Uppercase element name or the text node name.
     */
    get nodeName() { return this.tagName === "#text" ? "#text" : this.tagName.toUpperCase(); }

    /** Include text assigned before child elements, such as a step followed by a nested list.
     * @returns {Array<FakeRasterControlElement|{nodeName:string,textContent:string}>} Nodes in reading order.
     */
    get childNodes() {
        return this.textContent && this.tagName !== "#text"
            ? [{nodeName:"#text", textContent:this.textContent}, ...this.children] : this.children;
    }

    /** Find this element's nearest enclosing tag.
     * @param {string} tagName Tag name used by the control.
     * @return {FakeRasterControlElement|null} Matching element or null.
     */
    closest(tagName) {
        for (let node = this; node; node = node.parentElement) {
            if (node.tagName === tagName) return node;
        }
        return null;
    }

    /** Copy a menu option with its native value and text into another palette selector.
     * @return {FakeRasterControlElement} Detached copy of this option.
     */
    cloneNode() {
        const copy = this.ownerDocument.createElement(this.tagName);
        copy.value = this.value;
        copy.textContent = this.textContent;
        return copy;
    }

    /** Insert children ahead of the existing contents.
     * @param {...FakeRasterControlElement} children Children to attach.
     * @return {void}
     */
    prepend(...children) {
        for (const child of children.reverse()) this.insertBefore(child, this.children[0] ?? null);
    }

    /** Detach this element and clear focus if it contains the focused control. @return {void} */
    remove() {
        if (this.parentNode) {
            if (this.contains(this.ownerDocument?.activeElement)) this.ownerDocument.activeElement = null;
            this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        }
        this.parentNode = null;
    }

    /** Resolve tag and class selectors used by D3's axes.
     * @param {string} selector Tag name or single class selector.
     * @return {FakeRasterControlElement[]} Matching descendants.
     */
    querySelectorAll(selector) {
        return this.children.flatMap(child => [
            ...((selector.startsWith(".") ? (child.getAttribute("class") ?? "").split(" ").includes(selector.slice(1)) : child.tagName === selector) ? [child] : []),
            ...child.querySelectorAll(selector),
        ]);
    }

    /** Return the first matching chart descendant.
     * @param {string} selector Tag name or single class selector.
     * @return {FakeRasterControlElement|null} Matching element.
     */
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

    /**
     * Check ownership for focus-scoped keyboard interactions.
     * @param {FakeRasterControlElement|null} element Candidate descendant.
     * @return {boolean} Whether this element owns the candidate.
     */
    contains(element) {
        return element === this || this.children.some(child => child.contains(element));
    }

    /**
     * Replace existing text and child elements with the supplied content.
     *
     * @param {...(FakeRasterControlElement|string)} children Replacement elements or text.
     * @return {void}
     */
    replaceChildren(...children) {
        this.textContent = "";
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...children);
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

    /** Retain the native control's custom validation message.
     * @param {string} message Validation error, or empty when valid.
     * @return {void}
     */
    setCustomValidity(message) { this.validationMessage = message; }

    /**
     * Remove one element attribute.
     *
     * @param {string} name Attribute name.
     * @return {void}
     */
    removeAttribute(name) {
        this.attributes.delete(name);
    }

    /** Set a boolean attribute using the same presence rules as a browser.
     * @param {string} name Attribute name.
     * @param {boolean} [present] Whether to set the attribute, or toggle it when omitted.
     * @return {boolean} Whether the attribute is present after the call.
     */
    toggleAttribute(name, present = !this.attributes.has(name)) {
        if (present) this.setAttribute(name, "");
        else this.removeAttribute(name);
        return present;
    }

    /**
     * Return one element attribute.
     *
     * @param {string} name Attribute name.
     * @return {string|null} Attribute value or null when absent.
     */
    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    /**
     * Return deterministic control dimensions.
     *
     * @return {{left: number, width: number, height: number}} Horizontal origin and element dimensions.
     */
    getBoundingClientRect() {
        return { left: 0, width: 120, height: 48 };
    }

    /** Activate this control unless it is disabled. @return {void} */
    click() {
        if (!this.disabled) this.dispatchEvent(new Event("click", { bubbles: true }));
    }

    /** Select this field's text for replacement after inserting a stop. @return {void} */
    select() { this.selectedText = this.value; }

    /** Give this control focus in its fake document. @return {void} */
    focus() {
        if (this.ownerDocument !== null) {
            this.ownerDocument.activeElement = this;
        }
    }

    /**
     * Retain a requested scroll presentation for focused view assertions.
     *
     * @param {{block?: string, inline?: string}} options Scroll alignment.
     * @return {void}
     */
    scrollIntoView(options) {
        this.scrollRequests.push(options);
    }
}

/** Minimal selector and element factory used by focused adapter tests. */
export class FakeRasterControlDocument extends EventTarget {
    /** Create an empty document-backed selector registry. */
    constructor() {
        super();
        this.activeElement = null;
        this.elements = new Map();
        this.defaultView = { innerWidth: 1024, innerHeight: 768 };
    }

    /** Connect the style-sheet nodes used for focus, visibility and label ownership.
     * @return {FakeRasterControlElement} Initially hidden layer style sheet.
     */
    mountLayerStyleSheet() {
        const root = this.querySelector("#layer-style-editor");
        root.hidden = true;
        const opacityLabel = this.createElement("label");
        opacityLabel.append(this.querySelector("#layer-style-opacity"), this.querySelector("#layer-style-opacity-value"));
        const preview = this.querySelector("#vector-style-preview");
        preview.append(this.createElement("div"));
        root.append(this.querySelector("#close-layer-style"), opacityLabel, this.querySelector("#drawing-style-host"),
            this.querySelector("#paired-style-host"), this.querySelector("#layer-raster-style"), preview);
        return root;
    }

    /**
     * Mount the directory's retained view buttons and their close actions from the real markup.
     * @param {string} markup Application HTML containing the Open views group.
     * @param {string} listId ID of the group to mount.
     * @return {void}
     */
    mountOpenViews(markup, listId) {
        const list = this.querySelector("#" + listId);
        const contents = markup.split('id="' + listId + '"')[1].split("</div>")[0];
        const rows = /<button id="([^"]+)" class="open-view-button"[^>]*>([^<]+)<\/button>\s*<button id="([^"]+)" class="open-view-close"/g;
        for (const [, id, caption, closeId] of contents.matchAll(rows)) {
            const button = this.querySelector("#" + id);
            const close = this.querySelector("#" + closeId);
            button.id = id;
            button.textContent = caption;
            button.setAttribute("class", "open-view-button");
            close.classList.add("open-view-close");
            close.setAttribute("class", "open-view-close");
            const row = this.createElement("span");
            row.append(button, close);
            list.append(row);
        }
    }

    /**
     * Resolve a raster control, mounting the pixel picker in a full-window workspace on first use.
     *
     * @param {string} selector CSS selector.
     * @return {FakeRasterControlElement} Stable fake element.
     */
    querySelector(selector) {
        if (!this.elements.has(selector)) {
            const type = selector.endsWith("-color")
                ? "color"
                : selector.endsWith("-range")
                    ? "range"
                    : selector === "#raster-stop-value" ||
                        selector === "#raster-stop-opacity" ||
                        selector.endsWith("-number")
                        ? "number"
                        : "";
            this.elements.set(
                selector,
                new FakeRasterControlElement(type, this)
            );
            if (selector === "#raster-cursor-values") {
                const workspace = this.querySelector("#app");
                workspace.append(this.querySelector("#raster-cursor-marker"), this.elements.get(selector));
                workspace.getBoundingClientRect = () => ({
                    left: 0, top: 0, right: this.defaultView.innerWidth, bottom: this.defaultView.innerHeight,
                });
            }
        }
        if (selector === "#raster-series-formula-help") {
            this.elements.get(selector).content ??= {cloneNode: () => this.createElement("details")};
        }
        return this.elements.get(selector);
    }

    /**
     * Find registered controls marked with a layout attribute.
     * @param {string} selector Attribute presence selector, such as `[data-map-panel]`.
     * @return {FakeRasterControlElement[]} Controls carrying the named attribute.
     */
    querySelectorAll(selector) {
        const attribute = selector.slice(1, -1);
        return [...this.elements.values()].filter(element => element.getAttribute(attribute) !== null);
    }

    /**
     * Create one fake HTML element.
     *
     * @param {string} tagName HTML tag used by native-control event binding.
     * @return {FakeRasterControlElement|ReturnType<typeof createPaletteCanvas>} New element or palette canvas.
     */
    createElement(tagName) {
        if (tagName === "canvas") return createPaletteCanvas();
        const element = new FakeRasterControlElement("", this);
        element.tagName = tagName;
        return element;
    }

    /**
     * Create one fake SVG element.
     *
     * @param {string} namespaceURI SVG namespace.
     * @param {string} tagName SVG tag name.
     * @return {FakeRasterControlElement} New fake SVG element.
     */
    createElementNS(namespaceURI, tagName) {
        const element = new FakeRasterControlElement("", this);
        element.namespaceURI = namespaceURI;
        element.tagName = tagName;
        return element;
    }
}

/**
 * Contextual help and token completion for the Catalog search input.
 *
 * This component owns only search-assistance presentation and interaction.
 * The Catalog parser remains authoritative for executing the resulting text.
 */

import { CATALOG_SEARCH_FILTERS, getCatalogSearchTokens } from "./catalog.js";

/**
 * @typedef {Object} CatalogSearchTokenRange
 * @property {number} start Inclusive token start.
 * @property {number} end Exclusive token end.
 * @property {string} text Token text around the caret.
 */

/**
 * Find the Catalog token at the caret, including a quoted filter value.
 *
 * @param {string} value Complete Catalog search text.
 * @param {number} caretPosition Current input caret offset.
 * @return {CatalogSearchTokenRange} Current token boundaries and text.
 */
export function getCatalogSearchTokenRange(value, caretPosition) {
    const caret = Math.max(0, Math.min(value.length, caretPosition));
    return getCatalogSearchTokens(value).find(
        ({ start, end }) => start <= caret && caret <= end
    ) ?? { start: caret, end: caret, text: "" };
}

/**
 * Check whether choosing this filter completes the token being edited.
 * @param {Object} filter Parser-owned filter.
 * @param {string} token Lowercase token at the caret.
 * @return {boolean} True for a field, value or keyword prefix.
 */
function matchesFilter(filter, token) {
    return [filter.field, filter.token, filter.value, ...(filter.keywords ?? [])]
        .some(candidate => candidate?.startsWith(token)) || token.startsWith(filter.token);
}

/**
 * Return relevant filters without repeating fields already present elsewhere.
 *
 * A recognized prefix narrows the list. Ordinary literal search text keeps
 * every remaining filter visible so users can discover field syntax while
 * typing filenames or hazards.
 *
 * @param {string} value Complete Catalog search text.
 * @param {number} caretPosition Current input caret offset.
 * @param {ReadonlyArray<Object>} [filters=CATALOG_SEARCH_FILTERS] Supported
 * parser-owned filter descriptions.
 * @return {ReadonlyArray<Object>} Filters relevant to the current token.
 */
export function getCatalogSearchSuggestions(
    value,
    caretPosition,
    filters = CATALOG_SEARCH_FILTERS
) {
    const range = getCatalogSearchTokenRange(value, caretPosition);
    const otherTokens = getCatalogSearchTokens(value)
        .filter(({ start }) => start !== range.start)
        .map(({ text }) => text);
    const usedFields = new Set(
        otherTokens
            .map((token) => {
                const separatorIndex = token.indexOf(":");
                return separatorIndex > 0
                    ? token.slice(0, separatorIndex)
                    : "";
            })
            .map((field) => field.toLowerCase())
            .filter(Boolean)
    );
    const availableFilters = filters.filter(
        (filter) => !usedFields.has(filter.field)
    );
    const normalizedToken = range.text.toLowerCase();
    if (normalizedToken === "") {
        return availableFilters;
    }
    const matches = availableFilters.filter(filter => matchesFilter(filter, normalizedToken));
    return matches.length > 0 ? matches : availableFilters;
}

/**
 * Complete the filter at the caret, leaving space to type another filter
 * after a completed value at the end of the query.
 *
 * @param {string} value Complete Catalog search text.
 * @param {number} caretPosition Current input caret offset.
 * @param {{token:string}} filter Selected parser-owned filter description.
 * @return {{value:string,caretPosition:number}} Updated query and caret.
 */
export function applyCatalogSearchSuggestion(value, caretPosition, filter) {
    const range = getCatalogSearchTokenRange(value, caretPosition);
    const suffix = value.slice(range.end);
    const separator = suffix === "" && !filter.token.endsWith(":") ? " " : "";
    const complete = matchesFilter(filter, range.text.toLowerCase());
    const start = complete ? range.start : range.end;
    const inserted = (complete ? "" : " ") + filter.token + separator;
    return {
        value: value.slice(0, start) + inserted + suffix,
        caretPosition: start + inserted.length
    };
}

/**
 * Build a stable, unique DOM identifier from an executable filter token.
 *
 * @param {{token:string}} filter Parser-owned filter description.
 * @return {string} Identifier suitable for an ARIA active descendant.
 */
function getCatalogSearchSuggestionOptionId(filter) {
    const tokenIdentifier = filter.token
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return `catalog-search-suggestion-${tokenIdentifier}`;
}

/**
 * Accessible combobox/listbox presentation for Catalog search filters.
 */
export class CatalogSearchSuggestions {
    /**
     * Attach the filter picker to Catalog search and keep it beside the Catalog
     * while the user types or interacts with results.
     *
     * @param {Document} [documentContext=document] Catalog document.
     * @param {ReadonlyArray<Object>} [filters=CATALOG_SEARCH_FILTERS]
     * Parser-owned supported filter descriptions.
     * @throws {Error} When required Catalog search markup is absent.
     */
    constructor(
        documentContext = document,
        filters = CATALOG_SEARCH_FILTERS
    ) {
        this.document = documentContext;
        this.filters = filters;
        this.catalog = documentContext.querySelector("#eomap-catalog-region");
        this.input = documentContext.querySelector("#catalog-search");
        this.panel = documentContext.querySelector(
            "#catalog-search-suggestions"
        );
        this.list = documentContext.querySelector(
            "#catalog-search-suggestion-list"
        );
        const closeButton = documentContext.querySelector("#close-catalog-search-filters");
        this.trigger = documentContext.querySelector("#catalog-filters");
        if ([this.catalog, this.input, this.panel, this.list, closeButton, this.trigger].includes(null)) {
            throw new Error("Catalog search suggestions require their markup");
        }
        this.activeIndex = -1;
        this.visibleFilters = [];
        this.waitingForValue = false;

        this.input.setAttribute("aria-expanded", "false");
        this.trigger.addEventListener("click", () => {
            this.input.focus({preventScroll: true});
            if (!this.panel.hidden) this.close();
            else this.open(true);
        });
        this.input.addEventListener("input", event => {
            this.waitingForValue = false;
            if (event.isComposing) return;
            const token = getCatalogSearchTokenRange(this.input.value, this.input.selectionStart).text.toLowerCase();
            const incomplete = token && this.filters.some(filter =>
                filter.token.startsWith(token) && (filter.token !== token || !filter.searchImmediately));
            if (incomplete) this.open();
            else this.close();
        });
        this.input.addEventListener("keydown", (event) => {
            this.handleKeydown(event);
        });
        closeButton.addEventListener("click", () => {
            this.input.focus();
            this.close();
        });
        this.catalog.addEventListener("keydown", (event) => {
            if (event.key === "Escape") this.handleKeydown(event);
        });
        this.catalog.addEventListener("focusout", (event) => {
            if (event.relatedTarget !== this.input && event.relatedTarget !== this.trigger &&
                !this.panel.contains(event.relatedTarget)) {
                this.close();
            }
        });
        const anchorResizeObserver = new documentContext.defaultView.ResizeObserver(
            () => this.#positionSuggestions()
        );
        anchorResizeObserver.observe(this.catalog);
        anchorResizeObserver.observe(this.input);
        this.document.defaultView.addEventListener("resize", () => this.#positionSuggestions());
        this.document.addEventListener("scroll", () => this.#positionSuggestions(), true);
    }

    /**
     * Offer completions at the caret or another filter after the final field.
     * @param {boolean} [fromButton=false] The Filters button can extend a query without a trailing space.
     * @return {void}
     */
    open(fromButton = false) {
        const {value, selectionStart} = this.input;
        const caret = selectionStart ?? value.length;
        const append = fromButton && caret === value.length &&
            /^[a-z]+:.+/i.test(getCatalogSearchTokenRange(value, caret).text);
        this.visibleFilters = getCatalogSearchSuggestions(
            append ? value + " " : value, append ? caret + 1 : caret, this.filters
        );
        if (this.visibleFilters.length === 0) {
            this.close();
            return;
        }
        this.activeIndex = -1;
        this.render();
        this.panel.hidden = false;
        this.panel.showPopover();
        this.trigger.setAttribute("aria-expanded", "true");
        this.input.setAttribute("aria-expanded", "true");
        this.#positionSuggestions();
    }

    /** Close suggestions and remove the active-descendant relationship. @return {void} */
    close() {
        this.trigger.setAttribute("aria-expanded", "false");
        this.panel.hidePopover();
        this.panel.hidden = true;
        this.activeIndex = -1;
        this.input.setAttribute("aria-expanded", "false");
        this.input.removeAttribute("aria-activedescendant");
    }

    /**
     * Keep the list beside Catalog where it fits. Use the space below the
     * input on phones unless there is too little room for a choice.
     * @return {void}
     */
    #positionSuggestions() {
        if (this.panel.hidden) return;
        const {innerWidth, innerHeight} = this.document.defaultView;
        const anchor = this.input.getBoundingClientRect();
        if (anchor.bottom <= 0 || anchor.top >= innerHeight) {
            this.close();
            return;
        }
        const width = this.panel.getBoundingClientRect().width;
        const side = this.catalog.getBoundingClientRect().right + 8;
        const beside = side + width <= innerWidth - 8;
        const above = !beside && innerHeight - anchor.bottom < 140 && anchor.top > innerHeight - anchor.bottom;
        const left = beside ? side : Math.max(8, Math.min(anchor.left, innerWidth - width - 8));
        const top = beside ? Math.max(8, anchor.top) : anchor.bottom + 4;
        this.panel.style.left = `${left}px`;
        this.panel.style.top = above ? "auto" : `${top}px`;
        this.panel.style.bottom = above ? `${innerHeight - anchor.top + 4}px` : "auto";
        this.panel.style.maxHeight = `${above ? anchor.top - 12 : innerHeight - top - 8}px`;
    }

    /**
     * Render the current filter choices without moving focus from the input.
     *
     * @return {void}
     */
    render() {
        const optionElements = this.visibleFilters.map((filter, index) => {
            const option = this.document.createElement("button");
            const token = this.document.createElement("code");
            const label = this.document.createElement("span");
            option.type = "button";
            option.id = getCatalogSearchSuggestionOptionId(filter);
            option.className = "catalog-search-suggestion";
            option.setAttribute("role", "option");
            option.setAttribute(
                "aria-selected",
                String(index === this.activeIndex)
            );
            option.tabIndex = -1;
            token.textContent = filter.token;
            label.textContent = filter.label;
            option.title = filter.description;
            option.append(token, label);
            option.addEventListener("pointerdown", (event) => {
                event.preventDefault();
            });
            option.addEventListener("click", () => {
                this.apply(filter);
            });
            return option;
        });
        this.list.replaceChildren(...optionElements);
        const activeOption = optionElements[this.activeIndex] ?? null;
        if (activeOption === null) {
            this.input.removeAttribute("aria-activedescendant");
        } else {
            this.input.setAttribute(
                "aria-activedescendant",
                activeOption.id
            );
            activeOption.scrollIntoView({ block: "nearest" });
        }
    }

    /**
     * Insert a filter and leave focus in the query. Completed
     * filters run the usual search. A field prefix waits for its value.
     *
     * @param {Object} filter Parser-owned filter description.
     * @return {void}
     */
    apply(filter) {
        const update = applyCatalogSearchSuggestion(
            this.input.value,
            this.input.selectionStart ?? this.input.value.length,
            filter
        );
        this.input.value = update.value;
        this.input.setSelectionRange(
            update.caretPosition,
            update.caretPosition
        );
        this.input.focus();
        this.waitingForValue = !filter.searchImmediately;
        if (filter.searchImmediately) {
            this.input.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
            this.open();
        }
    }

    /**
     * Navigate or select filters from search, or dismiss the picker with Escape
     * while working in the Catalog.
     *
     * @param {KeyboardEvent} event Keyboard event from the Catalog.
     * @return {void}
     */
    handleKeydown(event) {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        if (event.key === "Escape" && !this.panel.hidden) {
            event.preventDefault();
            event.stopPropagation();
            if (this.panel.contains(this.document.activeElement)) this.input.focus();
            this.close();
            return;
        }
        if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
            return;
        }
        if (event.key === "Enter" && this.waitingForValue && this.activeIndex === -1) {
            this.input.dispatchEvent(new Event("input", {bubbles: true}));
            this.close();
            return;
        }
        if (this.panel.hidden) {
            if (event.key === "Enter") {
                return;
            }
            this.open();
        }
        if (this.visibleFilters.length === 0) {
            return;
        }
        if (event.key === "Enter") {
            const selectedFilter = this.visibleFilters[this.activeIndex];
            if (selectedFilter === undefined) {
                this.close();
                return;
            }
            event.preventDefault();
            this.apply(selectedFilter);
            return;
        }
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        this.activeIndex = this.activeIndex === -1
            ? direction === 1
                ? 0
                : this.visibleFilters.length - 1
            : (this.activeIndex + direction + this.visibleFilters.length) %
                this.visibleFilters.length;
        this.render();
    }
}

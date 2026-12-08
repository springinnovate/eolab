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
    const matches = availableFilters.filter((filter) =>
        [filter.field, filter.token, filter.value ?? "", ...filter.keywords]
            .filter(Boolean)
            .some((candidate) => candidate.startsWith(normalizedToken)) ||
        normalizedToken.startsWith(filter.token)
    );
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
    const inserted = filter.token + separator;
    return {
        value: value.slice(0, range.start) + inserted + suffix,
        caretPosition: range.start + inserted.length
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
        if ([this.catalog, this.input, this.panel, this.list, closeButton].includes(null)) {
            throw new Error("Catalog search suggestions require their markup");
        }
        this.activeIndex = -1;
        this.visibleFilters = [];

        this.input.setAttribute("aria-expanded", "false");
        this.input.addEventListener("focus", () => this.open());
        this.input.addEventListener("click", () => this.open());
        this.input.addEventListener("input", () => this.open());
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
            if (!this.catalog.contains(event.relatedTarget)) {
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

    /** Show the available filters for the token at the search caret. @return {void} */
    open() {
        this.visibleFilters = getCatalogSearchSuggestions(
            this.input.value,
            this.input.selectionStart ?? this.input.value.length,
            this.filters
        );
        if (this.visibleFilters.length === 0) {
            this.close();
            return;
        }
        this.activeIndex = -1;
        this.render();
        this.panel.hidden = false;
        this.panel.showPopover();
        this.input.setAttribute("aria-expanded", "true");
        this.#positionSuggestions();
    }

    /** Close suggestions and remove the active-descendant relationship. @return {void} */
    close() {
        this.panel.hidePopover();
        this.panel.hidden = true;
        this.activeIndex = -1;
        this.input.setAttribute("aria-expanded", "false");
        this.input.removeAttribute("aria-activedescendant");
    }

    /**
     * Align the popover with the search field, eight pixels to the right of
     * the whole Catalog. Hide it when its search field leaves the viewport.
     * @return {void}
     */
    #positionSuggestions() {
        if (this.panel.hidden) return;
        const { innerHeight } = this.document.defaultView;
        const anchor = this.input.getBoundingClientRect();
        if (anchor.bottom <= 0 || anchor.top >= innerHeight) {
            this.close();
            return;
        }
        this.panel.style.left = `${this.catalog.getBoundingClientRect().right + 8}px`;
        this.panel.style.top = `${anchor.top}px`;
        this.panel.style.maxHeight = `${Math.max(0, innerHeight - anchor.top - 8)}px`;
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
     * Insert a filter and keep the picker ready for the next choice. Completed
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

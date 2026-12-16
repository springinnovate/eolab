const ACTION_ICON_PATHS = {
    catalog: "M3 5c0-4 18-4 18 0s-18 4-18 0v14c0 4 18 4 18 0V5M3 12c0 4 18 4 18 0",
    file: "M5 2h9l5 5v15H5ZM14 2v6h5M8 12h8m-8 4h6",
    map: "m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3ZM9 3v15m6-12v15",
    style: "m4 20 5-1L20 8l-4-4L5 15z",
    zoom: "M8 3H3v5m0-5 5 5m8-5h5v5m0-5-5 5M3 16v5h5m-5 0 5-5m13 0v5h-5m5 0-5-5",
    rename: "m15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14v6Z",
    "copy-style": "M9 9h12v12H9ZM15 9V3H3v12h6",
    "style-unavailable": "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 1 0 0-19M5.3 5.3l13.4 13.4",
    "legend-collapse": "m6 15 6-6 6 6",
    "field-calculator": "M5 2h14v20H5ZM8 5h8v4H8ZM8 13h1m6 0h1m-8 4h1m6 0h1",
    "source-info": "M10 6H5v14h14v-5M13 3h8v8m-1-7-11 11",
    share: "M8 11l8-5m-8 7 8 5M3 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm13-8a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm0 15a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z",
    info: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18ZM12 11v6m0-10v.2",
    filter: "M3 4h18l-7 9v6l-4 2v-8Z",
    "view-polygons": "M3 5h18v14H3ZM3 10h18M3 15h18M9 5v14",
    "edit-field-display": "M4 5h16M4 12h16M4 19h16M8 3v4m8 3v4m-7 3v4",
    download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
    "add-view": "M8 8h13v13H8ZM16 8V3H3v13h5",
    "edit-geometry": "m3 18 3-9 9-6 6 12-10 6ZM3 18l8 3",
    calculate: "M3 3v18h18M7 17v-5m5 5V7m5 10V9",
    legend: "M3 6h2m3 0h13M3 12h2m3 0h13M3 18h2m3 0h13",
    "menu-remove": "M4 6h16m-13 0 1 15h8l1-15M9 6V3h6v3m-5 4v7m4-7v7",
    "undo-removal": "m9 4-5 5 5 5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
};

/** Draw a decorative symbol beside a layer label or inside a named button.
 * @param {Document} documentContext Document owning the control.
 * @param {string} action Layer icon key.
 * @return {SVGSVGElement|null} Decorative icon, or null for text alone.
 */
export function createLayerActionIcon(documentContext, action) {
    const pathData = ACTION_ICON_PATHS[action];
    if (!pathData) return null;
    const svg = documentContext.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const path = documentContext.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathData);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.7");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    return svg;
}

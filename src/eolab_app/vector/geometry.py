"""Bounded display-outline algorithm used by the registered Jobs operation."""

from typing import Any

from eolab_app.bounded_vector import (
    polygon_features,
    selection_summary,
    _limit_memory,
)
from eolab_app.catalog_selection import ResolvedCatalogSelection
from eolab_app.vector.display_geometry import display_geometry, polygon_location_markers


def build_outline(
    resolved: ResolvedCatalogSelection, *, locations_only: bool = False
) -> dict[str, Any]:
    """Return display outlines or location markers and the bounds of the matching polygons.

    The Job service calls this algorithm. Polygons are read from the original
    dataset one at a time; the input does not hold their coordinates.
    The simplified result is for drawing, not analysis.

    Args:
        resolved: Server-resolved dataset path, native layer name, attribute
            filter (for example, iso3 == "PER").
        locations_only: Return points for map display while keeping polygon coordinates private.

    Returns:
        A dict with ``geometry`` (a simplified WGS84 FeatureCollection) and
        ``bbox`` (the exact matching polygons' west, south, east, north bounds).

    Raises:
        ValueError: If geometry, source identity or bounded reading fails.
        RuntimeError: If the outline cannot fit its display budget.
    """
    with _limit_memory():
        summary = selection_summary(resolved)
        outline: dict[str, Any] = {"type": "FeatureCollection", "features": []}
        with polygon_features(resolved) as features:
            if locations_only:
                return {
                    "geometry": polygon_location_markers(features),
                    "bbox": summary["bbox"],
                }
            for geometry in features:
                part = display_geometry(
                    {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "properties": {},
                                "geometry": geometry,
                            }
                        ],
                    },
                    summary["bbox"],
                )
                outline["features"].extend(part["features"])
                outline = display_geometry(outline, summary["bbox"])
    return {"geometry": outline, "bbox": summary["bbox"]}

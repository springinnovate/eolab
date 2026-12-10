"""Identify the catalog item and file permissions for vector features and their spatial filters."""

from pydantic import BaseModel

from eolab_app.catalog.vector_contract import CatalogVectorRequest
from eolab_app.catalog_selection import CatalogSelection, referenced_layers
from eolab_jobs_protocol.catalog import CatalogUse, WorkerAction


def catalog_layer_uses(
    layer: CatalogVectorRequest, action: WorkerAction
) -> tuple[CatalogUse, ...]:
    """Identify the item and named source asset used for one layer.

    Args:
        layer: Catalog identity, optionally including the admitted vector file.
        action: Permission required for this use of the layer.

    Returns:
        The item permission and, for a resolved selection, the file permission.
    """
    item = CatalogUse(collection=layer.collection_id, item=layer.item_id, action=action)
    if isinstance(layer, CatalogSelection):
        return item, item.model_copy(update={"asset": layer.assetKey})
    return (item,)


def selected_catalog_uses(
    selection: BaseModel | None,
    action: WorkerAction,
    *,
    includes_source_geometry: bool = False,
) -> tuple[CatalogUse, ...]:
    """Declare the target use and the analysis reads that decide which features match.

    Args:
        selection: Operation source, optionally filtered against other layers.
        action: Use of the target features.
        includes_source_geometry: Whether the operation also delivers original target coordinates.

    Returns:
        Unique item and file permissions. Each spatial predicate contributes analysis reads.
    """
    uses: dict[CatalogUse, None] = {}
    if isinstance(selection, CatalogVectorRequest):
        uses.update(dict.fromkeys(catalog_layer_uses(selection, action)))
        if includes_source_geometry:
            uses.update(dict.fromkeys(catalog_layer_uses(selection, "downloads")))
    predicate = getattr(selection, "filter", None)
    if predicate is not None:
        for layer in referenced_layers(predicate):
            if isinstance(layer, CatalogVectorRequest):
                uses.update(dict.fromkeys(catalog_layer_uses(layer, "analyze")))
    return tuple(uses)

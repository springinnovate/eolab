"""Concrete STAC catalog adapter for raster application services."""

from typing import Any
from urllib.parse import quote

from eolab_app.raster.source_models import (
    TemporalVariableSelection,
)

import httpx2
from eolab_app.catalog.data_permissions import require_catalog_use
from eolab_app.catalog.rule_cache import CatalogRuleCache

from eolab_app.raster.errors import (
    RasterNotFoundError,
    RasterUpstreamError,
)
from eolab_app.raster.models import CatalogRasterRequest


class StacRasterCatalog:
    """Translate internal STAC responses into raster application results."""

    def __init__(
        self,
        catalog_client: httpx2.AsyncClient,
        catalog_internal_url: str,
        access_rules: CatalogRuleCache | None = None,
    ) -> None:
        """Create an adapter over a shared internal STAC client.

        Args:
            catalog_client: Shared client for the internal STAC API.
            catalog_internal_url: Internal STAC API base URL.
            access_rules: Application rule cache to populate from validated items.
        """
        self._catalog_client = catalog_client
        self._catalog_internal_url = catalog_internal_url.rstrip("/")
        self._access_rules = access_rules

    async def get_item(
        self,
        request: CatalogRasterRequest | TemporalVariableSelection,
    ) -> dict[str, Any]:
        """Load and validate the authoritative scanner-owned STAC Item.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            STAC Item matching the requested identity.

        Raises:
            RasterNotFoundError: If the Item does not exist.
            RasterUpstreamError: If the catalog is unavailable or invalid.
        """
        item_url = (
            f"{self._catalog_internal_url}/collections/"
            f"{quote(request.collection_id, safe='')}/items/{quote(request.item_id, safe='')}"
        )
        revision = self._access_rules.revision if self._access_rules else None
        try:
            response = await self._catalog_client.get(
                item_url,
                headers={"Accept": "application/geo+json"},
            )
        except httpx2.RequestError as error:
            raise RasterUpstreamError(
                "The STAC catalog service is unavailable"
            ) from error
        if response.status_code == 404:
            raise RasterNotFoundError("Catalog Item not found")
        if response.status_code != 200:
            raise RasterUpstreamError(
                "The STAC catalog returned an unexpected response"
            )

        try:
            item = response.json()
        except ValueError as error:
            raise RasterUpstreamError(
                "The STAC catalog returned an invalid Item"
            ) from error
        if (
            not isinstance(item, dict)
            or item.get("id") != request.item_id
            or item.get("collection") != request.collection_id
        ):
            raise RasterUpstreamError(
                "The STAC catalog returned an invalid Item"
            )
        await require_catalog_use(item)
        if self._access_rules and revision is not None:
            self._access_rules.remember(item, revision)
        return item

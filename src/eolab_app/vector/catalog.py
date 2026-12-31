"""Concrete STAC catalog adapter for vector visualization workflows."""

from contextlib import nullcontext
from typing import Any

import httpx2
import psycopg
from psycopg.types.json import Jsonb

from eolab_app.catalog.data_permissions import require_catalog_use
from eolab_app.catalog.rule_cache import CatalogRuleCache

from eolab_app.vector.errors import VectorNotFoundError, VectorUpstreamError
from eolab_app.vector.models import CatalogVectorRequest, VECTOR_RENDERING_METADATA_KEY


class StacVectorCatalog:
    """Read authorized STAC Items and update their rendering decisions in pgSTAC."""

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
            access_rules: Application rule cache for reads and assessment writes.
        """
        self._catalog_client = catalog_client
        self._catalog_internal_url = catalog_internal_url.rstrip("/")
        self._access_rules = access_rules

    async def get_item(
        self,
        request: CatalogVectorRequest,
    ) -> dict[str, Any]:
        """Load and validate one authoritative scanner-owned vector Item.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            STAC Item matching the requested identity.

        Raises:
            VectorNotFoundError: If the Item does not exist.
            VectorUpstreamError: If the catalog is unavailable or invalid.
        """
        item_url = (
            f"{self._catalog_internal_url}/collections/"
            f"{request.collection_id}/items/{request.item_id}"
        )
        revision = self._access_rules.revision if self._access_rules else None
        try:
            response = await self._catalog_client.get(
                item_url,
                headers={"Accept": "application/geo+json"},
            )
        except httpx2.RequestError as error:
            raise VectorUpstreamError(
                "The STAC catalog service is unavailable"
            ) from error
        if response.status_code == 404:
            raise VectorNotFoundError("Catalog Item not found")
        if response.status_code != 200:
            raise VectorUpstreamError(
                "The STAC catalog returned an unexpected response"
            )
        try:
            item = response.json()
        except ValueError as error:
            raise VectorUpstreamError(
                "The STAC catalog returned an invalid Item"
            ) from error
        if (
            not isinstance(item, dict)
            or item.get("id") != request.item_id
            or item.get("collection") != request.collection_id
        ):
            raise VectorUpstreamError(
                "The STAC catalog returned an invalid Item"
            )
        await require_catalog_use(item)
        if self._access_rules and revision is not None:
            self._access_rules.remember(item, revision)
        return item

    async def save_assessment(
        self, request: CatalogVectorRequest, rendering: dict[str, Any]
    ) -> None:
        """Update only the rendering decision so concurrent scan repairs survive.

        Args:
            request: Authorized Collection and Item identity.
            rendering: Complete visualization decision for the selected layer.

        Raises:
            VectorNotFoundError: If the Item was removed during assessment.
            VectorUpstreamError: If the Catalog cannot save the decision.
        """
        try:
            with self._access_rules.writing() if self._access_rules else nullcontext():
                async with await psycopg.AsyncConnection.connect() as connection:
                    cursor = await connection.execute(
                        """
                        UPDATE pgstac.items SET content = jsonb_set(content, %s, %s)
                        WHERE collection = %s AND id = %s
                        """,
                        (
                            ["properties", VECTOR_RENDERING_METADATA_KEY],
                            Jsonb(rendering),
                            request.collection_id,
                            request.item_id,
                        ),
                    )
        except psycopg.Error as error:
            raise VectorUpstreamError(
                "The STAC catalog could not save the vector assessment"
            ) from error
        if cursor.rowcount == 0:
            raise VectorNotFoundError("Catalog Item not found")

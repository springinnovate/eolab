"""Direct pgSTAC inventory, deletion, and count-cache adapter."""

import json
from collections.abc import AsyncIterator, Iterable
from typing import Any

import psycopg
from pydantic import TypeAdapter

from eolab_app.catalog.collections import (
    MOUNTED_GEOTIFF_COLLECTION_ID,
    TEMPORAL_COLLECTION_ID,
)
from eolab_app.catalog.models import CatalogItemSource, DescriptorSource
from eolab_app.catalog.descriptors import DESCRIPTOR_SOURCE_KEY
from eolab_app.catalog.asset_access import get_asset_source_href
from eolab_app.catalog.descriptor_contract import NONSPATIAL_COLLECTION_ID
from eolab_app.vector_field_values import (
    CatalogVectorFieldValueQuery,
    VectorFieldValuePage,
    VectorFieldValuesUnavailable,
    VECTOR_FIELD_VALUES_KEY,
)

DESCRIPTOR_SOURCE_ADAPTER: TypeAdapter[DescriptorSource] = TypeAdapter(DescriptorSource)
"""Validate persisted descriptor ownership with one compiled schema."""


class PgStacCatalogDatabase:
    """Implement catalog database operations through libpq."""

    async def get_catalog_item(
        self, collection_id: str, item_id: str
    ) -> dict[str, Any] | None:
        """Return the complete internal item used to check a catalog operation by identity.

        Args:
            collection_id: Owning collection.
            item_id: Item within that collection.

        Returns:
            Stored metadata with its authoritative identity, or None for a missing item.

        Raises:
            psycopg.Error: If the catalog cannot be read.
        """
        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                "SELECT content FROM pgstac.items WHERE collection=%s AND id=%s",
                (collection_id, item_id),
            )
            row = await cursor.fetchone()
        return {**row[0], "collection": collection_id, "id": item_id} if row else None

    async def get_catalog_asset(
        self,
        collection_id: str,
        item_id: str,
        asset_key: str,
    ) -> dict[str, Any] | None:
        """Return one authoritative Asset selected entirely by catalog identity.

        Args:
            collection_id: Owning Collection identifier.
            item_id: Item identifier within the Collection.
            asset_key: Named Asset key within the Item.

        Returns:
            Stored Asset metadata, or None when the Item/Asset does not exist.

        Raises:
            psycopg.Error: If the catalog query fails.
        """
        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                "SELECT content->'assets'->%s FROM pgstac.items WHERE collection=%s AND id=%s",
                (asset_key, collection_id, item_id),
            )
            row = await cursor.fetchone()
        return row[0] if row is not None else None

    async def descriptor_sources(
        self,
        collection_identifiers: tuple[str, ...],
    ) -> tuple[DescriptorSource, ...]:
        """Read prior sidecar ownership so invalid edits cannot expose bare sources.

        Args:
            collection_identifiers: Scanner-owned Collections to inventory.

        Returns:
            Validated private descriptor records, without opening source files.

        Raises:
            psycopg.Error: If the catalog query fails.
            ValueError: If persisted ownership violates its stored contract.
        """
        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                "SELECT DISTINCT content->'assets'->%s FROM pgstac.items "
                "WHERE collection=ANY(%s) AND content->'assets' ? %s",
                (
                    DESCRIPTOR_SOURCE_KEY,
                    list(collection_identifiers),
                    DESCRIPTOR_SOURCE_KEY,
                ),
            )
            return tuple(
                [
                    DESCRIPTOR_SOURCE_ADAPTER.validate_python(row[0])
                    async for row in cursor
                ]
            )

    async def get_vector_field_values(
        self, query: CatalogVectorFieldValueQuery
    ) -> VectorFieldValuePage | None:
        """Search prepared Item metadata and return only one bounded value page.

        Args:
            query: Catalog identity, string field, Unicode substring and page bounds.

        Returns:
            Exact stored strings in admission order and whether source values
            were omitted, or None for an absent Item. No source features or
            entire inventory are returned to the caller.

        Raises:
            VectorFieldValuesUnavailable: If explicit scan/refresh is needed or
                the chosen field has no string inventory.
            psycopg.Error: If the Catalog database is unavailable.
        """

        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                """
                WITH source AS (
                    SELECT content->'properties'->%s AS inventory
                    FROM pgstac.items WHERE collection = %s AND id = %s
                )
                SELECT inventory IS NOT NULL, inventory ? %s,
                    (inventory->%s->>'truncated')::boolean,
                    ARRAY(
                        SELECT entry->>0
                        FROM jsonb_array_elements(COALESCE(inventory->%s->'values', '[]'::jsonb))
                            WITH ORDINALITY AS choices(entry, position)
                        WHERE strpos(entry->>1, %s) > 0
                        ORDER BY position OFFSET %s LIMIT %s
                    )
                FROM source
                """,
                (
                    VECTOR_FIELD_VALUES_KEY,
                    query.collection_id,
                    query.item_id,
                    query.field,
                    query.field,
                    query.field,
                    query.search.casefold(),
                    query.offset,
                    query.limit + 1,
                ),
            )
            row = await cursor.fetchone()
        if row is None:
            return None
        prepared, field_prepared, truncated, values = row
        if not prepared:
            raise VectorFieldValuesUnavailable(
                "Values were not prepared for this source. Run a Catalog scan to refresh it."
            )
        if not field_prepared:
            raise VectorFieldValuesUnavailable(
                "Choose a string field with prepared values."
            )
        return VectorFieldValuePage(
            field=query.field,
            values=tuple(values[: query.limit]),
            nextOffset=(
                query.offset + query.limit if len(values) > query.limit else None
            ),
            truncated=truncated,
        )

    async def existing_item_keys(
        self,
        collection_identifiers: tuple[str, ...],
    ) -> set[tuple[str, str]]:
        """Return Collection and Item identifiers from pgSTAC.

        Args:
            collection_identifiers: Collections included in the inventory.

        Returns:
            Existing Collection and Item identifier pairs.

        Raises:
            psycopg.Error: If the inventory query fails.
        """
        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                "SELECT collection, id FROM pgstac.items WHERE collection = ANY(%s)",
                (list(collection_identifiers),),
            )
            return {(row[0], row[1]) async for row in cursor}

    async def random_matching_item(
        self,
        search_request: dict[str, Any],
        excluded_item: tuple[str, str] | None,
    ) -> dict[str, Any] | None:
        """Return one random Item matching a standard STAC search.

        Args:
            search_request: Filter and datetime fields from Item Search.
            excluded_item: Collection and Item identifiers to avoid when
                another match exists.

        Returns:
            One complete STAC Item, or ``None`` when nothing matches.

        Raises:
            psycopg.Error: If pgSTAC rejects the search or is unavailable.
        """
        excluded_collection, excluded_item_id = (
            excluded_item if excluded_item is not None else (None, None)
        )
        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                """
                SELECT pgstac.eolab_random_matching_item(
                    %s::jsonb,
                    %s,
                    %s
                )
                """,
                (
                    json.dumps(search_request),
                    excluded_collection,
                    excluded_item_id,
                ),
            )
            row = await cursor.fetchone()
        if row is None:
            raise RuntimeError("pgSTAC returned no random-selection row")
        return row[0]

    async def scanner_item_pages(
        self,
        collection_identifiers: tuple[str, ...],
        page_size: int,
    ) -> AsyncIterator[list[CatalogItemSource]]:
        """Stream scanner-owned source Assets in stable key order.

        Args:
            collection_identifiers: Scanner-owned Collections to inspect.
            page_size: Maximum number of Items in each page.

        Yields:
            Pages ordered by Collection and Item identifier.

        Raises:
            psycopg.Error: If a paging query fails.
            ValueError: If a scanner-owned Item lacks a required Asset.
        """
        after: tuple[str, str] | None = None
        async with await psycopg.AsyncConnection.connect() as connection:
            while True:
                if after is None:
                    cursor = await connection.execute(
                        """
                        SELECT collection, id, content->'assets'
                        FROM pgstac.items
                        WHERE collection = ANY(%s)
                        ORDER BY collection, id
                        LIMIT %s
                        """,
                        (list(collection_identifiers), page_size),
                    )
                else:
                    cursor = await connection.execute(
                        """
                        SELECT collection, id, content->'assets'
                        FROM pgstac.items
                        WHERE collection = ANY(%s)
                          AND (collection, id) > (%s, %s)
                        ORDER BY collection, id
                        LIMIT %s
                        """,
                        (
                            list(collection_identifiers),
                            after[0],
                            after[1],
                            page_size,
                        ),
                    )
                rows = await cursor.fetchall()
                if not rows:
                    return
                page = [
                    catalog_item_source(collection, item_id, assets)
                    for collection, item_id, assets in rows
                ]
                yield page
                after = (page[-1].collection, page[-1].item_id)

    async def delete_item_batches(
        self,
        item_batches: Iterable[list[tuple[str, str]]],
    ) -> int:
        """Delete bounded key batches in one pgSTAC transaction.

        Args:
            item_batches: Batches of Collection and Item identifier pairs.

        Returns:
            Number of Items removed.

        Raises:
            psycopg.Error: If deletion fails. The context manager rolls the
                transaction back before propagating the failure.
        """
        removed = 0
        async with await psycopg.AsyncConnection.connect() as connection:
            for item_keys in item_batches:
                collections, item_ids = zip(*item_keys, strict=True)
                cursor = await connection.execute(
                    """
                    DELETE FROM pgstac.items AS item
                    USING unnest(%s::text[], %s::text[])
                        AS stale(collection, id)
                    WHERE item.collection = stale.collection
                      AND item.id = stale.id
                    """,
                    (list(collections), list(item_ids)),
                )
                removed += cursor.rowcount
        return removed

    async def invalidate_search_count_cache(self) -> None:
        """Discard cached Item Search counts after a scan.

        Raises:
            psycopg.Error: If the cache invalidation query fails.
        """
        async with await psycopg.AsyncConnection.connect() as connection:
            await connection.execute("DELETE FROM pgstac.search_wheres")

    async def delete_replaced_temporal_items(
        self, items: list[dict[str, Any]]
    ) -> tuple[tuple[str, str], ...]:
        """Delete old temporal IDs that reference a newly published descriptor.

        Args:
            items: Nonempty temporal Item batch already published by the scanner,
                with one current ID per descriptor.

        Returns:
            Deleted Collection and Item identifiers. Other descriptors,
            Collections and the published IDs are retained.

        Raises:
            psycopg.Error: If deletion fails; the transaction is rolled back.
        """
        item_ids, descriptor_hrefs = zip(
            *(
                (item["id"], item["assets"]["eolab:temporal-source"]["href"])
                for item in items
            )
        )
        async with await psycopg.AsyncConnection.connect() as connection:
            cursor = await connection.execute(
                """
                DELETE FROM pgstac.items AS item
                USING unnest(%s::text[], %s::text[]) AS published(id, href)
                WHERE item.collection = %s
                  AND item.content->'assets'->'eolab:temporal-source'->>'href'
                      = published.href
                  AND item.id <> published.id
                RETURNING item.collection, item.id
                """,
                (list(item_ids), list(descriptor_hrefs), TEMPORAL_COLLECTION_ID),
            )
            return tuple(await cursor.fetchall())


def catalog_item_source(
    collection: str,
    item_id: str,
    assets: dict[str, Any],
) -> CatalogItemSource:
    """Extract source Assets required by a scanner-owned Collection.

    Args:
        collection: Collection containing the Item.
        item_id: Item identifier within the Collection.
        assets: STAC Asset mapping stored by pgSTAC.

    Returns:
        Item identity and its required source Asset locations.

    Raises:
        ValueError: If a required source Asset is missing.
    """
    descriptor = (
        DESCRIPTOR_SOURCE_ADAPTER.validate_python(assets[DESCRIPTOR_SOURCE_KEY])
        if DESCRIPTOR_SOURCE_KEY in assets
        else None
    )
    if collection == NONSPATIAL_COLLECTION_ID:
        if descriptor is None:
            raise ValueError("Nonspatial Item has no descriptor ownership")
        required_asset_keys = (
            (descriptor.primary_asset_key,)
            if descriptor.primary_relative_path is not None
            else ()
        )
    elif collection == TEMPORAL_COLLECTION_ID:
        required_asset_keys = ("eolab:temporal-source",)
    elif collection == MOUNTED_GEOTIFF_COLLECTION_ID or item_id.startswith(
        ("geopackage-", "geojson-", "file-geodatabase-")
    ):
        required_asset_keys = ("data",)
    elif item_id.startswith("zipped-shapefile-"):
        required_asset_keys = ("archive",)
    else:
        required_asset_keys = ("shp", "shx", "dbf", "prj")
    try:
        asset_hrefs = tuple(
            get_asset_source_href(assets[key]) for key in required_asset_keys
        )
        if any(href is None for href in asset_hrefs):
            raise ValueError("Catalog Item has malformed private source metadata")
    except KeyError as error:
        raise ValueError(
            f"{collection}/{item_id} is missing required source Assets"
        ) from error
    return CatalogItemSource(collection, item_id, asset_hrefs, descriptor)

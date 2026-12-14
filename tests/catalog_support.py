"""Shared in-memory collaborators for catalog scanning tests."""

from collections.abc import AsyncIterator
from contextlib import AbstractAsyncContextManager
from typing import Any

from eolab_app.catalog.collections import TEMPORAL_COLLECTION_ID
from eolab_app.catalog.models import CatalogItemSource, DescriptorSource
from eolab_app.catalog.descriptors import DESCRIPTOR_SOURCE_KEY
from pydantic import TypeAdapter
from eolab_app.catalog.pgstac import catalog_item_source
from eolab_app.catalog.stac_api import stamp_temporal_publications


class RecordingCatalogSession:
    """Record Collection and Item writes in memory.

    Attributes:
        stamp_temporal_items: Simulate STAC publication for catalog consumers.
            Leave disabled to inspect the scanner's original metadata.
    """

    def __init__(self, item_error: Exception | None = None) -> None:
        """Configure an optional bulk-write failure.

        Args:
            item_error: Exception raised by each Item write when supplied.
        """
        self.collections: dict[str, dict[str, Any]] = {}
        self.items: dict[tuple[str, str], dict[str, Any]] = {}
        self.item_batches: list[list[dict[str, Any]]] = []
        self.item_error = item_error
        self.stamp_temporal_items: bool = False

    async def __aenter__(self) -> "RecordingCatalogSession":
        """Return the open in-memory session.

        Returns:
            This recording session.
        """
        return self

    async def __aexit__(self, *exception_details: object) -> None:
        """Accept asynchronous context-manager teardown.

        Args:
            *exception_details: Exception context supplied by the protocol.
        """

    async def upsert_collection(self, collection: dict[str, Any]) -> None:
        """Record one Collection by identifier.

        Args:
            collection: Complete STAC Collection document.
        """
        self.collections[collection["id"]] = collection

    async def upsert_items(self, items: list[dict[str, Any]]) -> None:
        """Record a batch or raise the configured failure.

        Args:
            items: STAC Item batch.

        Raises:
            Exception: The configured test failure, when present.
        """
        self.item_batches.append(items)
        if self.item_error is not None:
            raise self.item_error
        stored_items = (
            stamp_temporal_publications(items) if self.stamp_temporal_items else items
        )
        self.items.update(
            ((item["collection"], item["id"]), item) for item in stored_items
        )


class RecordingCatalogWriter:
    """Return the same in-memory write session for every scan."""

    def __init__(self, item_error: Exception | None = None) -> None:
        """Configure an optional Item-write failure.

        Args:
            item_error: Exception raised by Item writes when supplied.
        """
        self.write_session = RecordingCatalogSession(item_error)

    def session(self) -> AbstractAsyncContextManager[RecordingCatalogSession]:
        """Return the reusable recording session.

        Returns:
            Async context manager implementing catalog writes.
        """
        return self.write_session


class RecordingCatalogDatabase:
    """Record direct catalog operations requested by a scanner."""

    def __init__(self, catalog_writer: RecordingCatalogWriter) -> None:
        """Use written Items as the in-memory database inventory.

        Args:
            catalog_writer: Writer whose session owns the Item mapping.
        """
        self.catalog_writer = catalog_writer
        self.search_count_cache_invalidations = 0
        self.deleted_batches: list[list[tuple[str, str]]] = []
        self.requested_page_sizes: list[int] = []

    async def descriptor_sources(
        self, collection_identifiers: tuple[str, ...]
    ) -> tuple[DescriptorSource, ...]:
        """Read private descriptor records from the in-memory catalog.

        Args:
            collection_identifiers: Scanner-owned Collections to inventory.

        Returns:
            Validated stored ownership records.
        """
        return tuple(
            TypeAdapter(DescriptorSource).validate_python(
                item["assets"][DESCRIPTOR_SOURCE_KEY]
            )
            for (collection, _), item in self.catalog_writer.write_session.items.items()
            if collection in collection_identifiers
            and DESCRIPTOR_SOURCE_KEY in item.get("assets", {})
        )

    async def existing_item_keys(
        self,
        collection_identifiers: tuple[str, ...],
    ) -> set[tuple[str, str]]:
        """Return written Items in requested Collections.

        Args:
            collection_identifiers: Collections included in the inventory.

        Returns:
            Matching Collection and Item identifiers.
        """
        return {
            key
            for key in self.catalog_writer.write_session.items
            if key[0] in collection_identifiers
        }

    async def scanner_item_pages(
        self,
        collection_identifiers: tuple[str, ...],
        page_size: int,
    ) -> AsyncIterator[list[CatalogItemSource]]:
        """Yield stable bounded pages from the in-memory inventory.

        Args:
            collection_identifiers: Collections included in reconciliation.
            page_size: Maximum Items per page.

        Yields:
            Scanner-owned source Asset pages.
        """
        self.requested_page_sizes.append(page_size)
        scanner_items = [
            catalog_item_source(collection, item_id, item["assets"])
            for (collection, item_id), item in sorted(
                self.catalog_writer.write_session.items.items()
            )
            if collection in collection_identifiers and item.get("assets")
        ]
        for page_start in range(0, len(scanner_items), page_size):
            yield scanner_items[page_start : page_start + page_size]

    async def delete_item_batches(
        self,
        item_batches,
    ) -> int:
        """Remove all supplied keys from the in-memory inventory.

        Args:
            item_batches: Iterable of bounded key batches.

        Returns:
            Number of existing Items removed.
        """
        batches = list(item_batches)
        self.deleted_batches.extend(batches)
        removed = 0
        for item_batch in batches:
            for item_key in item_batch:
                if self.catalog_writer.write_session.items.pop(item_key, None):
                    removed += 1
        return removed

    async def invalidate_search_count_cache(self) -> None:
        """Record one count-cache invalidation."""
        self.search_count_cache_invalidations += 1

    async def delete_replaced_temporal_items(
        self, items: list[dict[str, Any]]
    ) -> tuple[tuple[str, str], ...]:
        """Remove previous temporal IDs for the supplied published descriptors.

        Args:
            items: Nonempty temporal batch successfully written by the scanner.

        Returns:
            Removed Collection and Item identifiers.
        """
        published = {
            item["assets"]["eolab:temporal-source"]["href"]: item["id"]
            for item in items
        }
        stored_items = self.catalog_writer.write_session.items
        retired = tuple(
            key
            for key, item in stored_items.items()
            if key[0] == TEMPORAL_COLLECTION_ID
            and (href := item["assets"]["eolab:temporal-source"]["href"]) in published
            and key[1] != published[href]
        )
        for key in retired:
            del stored_items[key]
        return retired

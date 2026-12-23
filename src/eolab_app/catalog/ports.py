"""External contracts used by the catalog scan coordinator."""

from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from contextlib import AbstractAsyncContextManager
from typing import Any, Protocol
from pathlib import Path

from eolab_app.catalog.models import (
    CatalogItemSource,
    DescriptorSource,
    DatasetCandidate,
    DatasetMetadataResult,
    ReconciliationStatus,
    ScanError,
)


class DatasetDiscovery(Protocol):
    """Discover supported datasets within the configured source mount."""

    def discover(
        self, retained_sources: tuple[DescriptorSource, ...] = ()
    ) -> tuple[list[DatasetCandidate], list[ScanError]]:
        """Return deterministic candidates and tolerated walk errors.

        Args:
            retained_sources: Existing claims preserved after invalid/unscanned edits.

        Returns:
            Discovered datasets and directory traversal failures.
        """


class DatasetMetadataReader(Protocol):
    """Stream bounded metadata extraction results."""

    def results(
        self,
        dataset_candidates: list[DatasetCandidate],
    ) -> AsyncIterator[DatasetMetadataResult]:
        """Extract one result for every candidate.

        Args:
            dataset_candidates: Datasets awaiting metadata extraction.

        Yields:
            Per-source zero-or-more Item successes and captured failures.
        """


class DatasetItemFinalizer(Protocol):
    """Complete external assessments before scanner Item persistence."""

    async def finalize(self, item: dict[str, Any]) -> dict[str, Any]:
        """Finalize one freshly extracted STAC Item.

        Args:
            item: Complete metadata-worker Item.

        Returns:
            Item ready for authoritative catalog persistence.

        Raises:
            Exception: Propagates an external finalization failure.
        """
        ...


class CatalogReconciler(Protocol):
    """Verify and remove missing scanner-owned Items."""

    async def reconcile(
        self,
        status: ReconciliationStatus,
        *,
        protected_paths: tuple[Path, ...] = (),
        source_paths: tuple[Path, ...] = (),
        verify_source: Callable[[], Awaitable[None]] | None = None,
    ) -> int:
        """Run reconciliation while updating typed progress.

        Args:
            status: Mutable reconciliation status for the active scan.
            protected_paths: Failed descriptor/directory paths whose records remain.
            source_paths: Explicit scan scope; other descriptor records remain.
            verify_source: Optional share check immediately before deletion.

        Returns:
            Number of Items removed, or zero after a captured failure.
        """


class CatalogWriteSession(Protocol):
    """Catalog operations required by one scan."""

    async def upsert_collection(self, collection: dict[str, Any]) -> None:
        """Create or replace a STAC Collection.

        Args:
            collection: Complete STAC Collection document.
        """

    async def upsert_items(self, items: list[dict[str, Any]]) -> None:
        """Create or replace a batch of STAC Items.

        Args:
            items: Nonempty batch belonging to one Collection.
        """


class CatalogWriter(Protocol):
    """Factory for a scan-scoped catalog write session."""

    def session(self) -> AbstractAsyncContextManager[CatalogWriteSession]:
        """Open one catalog write session.

        Returns:
            Async context manager for a shared write session.
        """


class CatalogDatabase(Protocol):
    """Direct catalog operations needed outside STAC Transactions."""

    async def descriptor_sources(
        self,
        collection_identifiers: tuple[str, ...],
    ) -> tuple[DescriptorSource, ...]:
        """Return previously admitted sidecar ownership for source-claim preparation.

        Args:
            collection_identifiers: Scanner-owned Collections to inventory.

        Returns:
            Validated descriptor ownership without source payload reads.
        """

    async def existing_item_keys(
        self,
        collection_identifiers: tuple[str, ...],
    ) -> set[tuple[str, str]]:
        """Return Collection and Item identifiers already stored.

        Args:
            collection_identifiers: Collections included in the inventory.

        Returns:
            Existing Collection and Item identifier pairs.
        """

    def scanner_item_pages(
        self,
        collection_identifiers: tuple[str, ...],
        page_size: int,
    ) -> AsyncIterator[list[CatalogItemSource]]:
        """Stream bounded pages of scanner-owned source Assets.

        Args:
            collection_identifiers: Scanner-owned Collections to inspect.
            page_size: Maximum number of Items in each page.

        Yields:
            Pages ordered by Collection and Item identifier.
        """

    async def delete_item_batches(
        self,
        item_batches: Iterable[list[tuple[str, str]]],
    ) -> int:
        """Atomically delete bounded batches of Collection and Item IDs.

        Args:
            item_batches: Batches of Collection and Item identifier pairs.

        Returns:
            Number of Items removed.
        """

    async def invalidate_search_count_cache(self) -> None:
        """Discard cached Item Search counts after a scan."""

    async def delete_replaced_temporal_items(
        self, items: list[dict[str, Any]]
    ) -> tuple[tuple[str, str], ...]:
        """Remove previous IDs for successfully published temporal descriptors.

        Args:
            items: Nonempty, single-Collection batch of temporal Items whose
                publication succeeded. Each descriptor has one current ID.

        Returns:
            Deleted Collection and Item identifiers, for cache invalidation.
            Items with another descriptor or the published ID are retained.
        """

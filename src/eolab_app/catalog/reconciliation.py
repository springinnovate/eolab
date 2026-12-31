"""Bounded verification and deletion of missing scanner-owned Items."""

import asyncio
import json
import tempfile
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from itertools import batched
from pathlib import Path
from urllib.parse import unquote, urlsplit

from eolab_app.catalog.collections import SCAN_COLLECTION_IDENTIFIERS, TEMPORAL_COLLECTION_ID
from eolab_app.catalog.models import CatalogItemSource, ReconciliationStatus
from eolab_app.catalog.ports import CatalogDatabase
from eolab_app.catalog.descriptors import source_path_from_relative

DEFAULT_RECONCILIATION_PAGE_SIZE = 500
DEFAULT_RECONCILIATION_CONCURRENCY = 8
DEFAULT_RECONCILIATION_SPOOL_MEMORY_BYTES = 1024 * 1024


@dataclass
class RemovalPlan:
    """Combine all proposed retirements before making any destructive change.

    Attributes:
        begin: Suspend outstanding work and identify the source before discovery.
        commit: Review the complete proposal after the scan succeeded. Return the
            keys actually retired for invalidation of dependent readers.
        missing: Missing mounted Items verified during reconciliation.
        replaced: Superseded descriptor or temporal ownership.
        temporal: Temporal descriptors mapped to their newly published Item IDs.
        incomplete: Some datasets could not be indexed, so the inventory cannot
            establish which local copies have lost all their references.
    """

    begin: Callable[[], Awaitable[None]]
    commit: Callable[["RemovalPlan"], Awaitable[tuple[tuple[str, str], ...]]]
    missing: set[tuple[str, str]] = field(default_factory=set)
    replaced: set[tuple[str, str]] = field(default_factory=set)
    temporal: dict[str, str] = field(default_factory=dict)
    incomplete: bool = False

    async def start(self) -> None:
        """Discard the previous scan's observations before taking a new inventory."""
        self.missing.clear()
        self.replaced.clear()
        self.temporal.clear()
        self.incomplete = False
        await self.begin()


class MissingItemReconciler:
    """Verify all destructive candidates before deleting any Item."""

    def __init__(
        self,
        source_root: Path,
        catalog_database: CatalogDatabase,
        item_batch_size: int,
        *,
        page_size: int = DEFAULT_RECONCILIATION_PAGE_SIZE,
        concurrency: int = DEFAULT_RECONCILIATION_CONCURRENCY,
        spool_memory_bytes: int = DEFAULT_RECONCILIATION_SPOOL_MEMORY_BYTES,
        review: RemovalPlan | None = None,
    ) -> None:
        """Configure missing-Item reconciliation.

        Args:
            source_root: Root of the mounted scan source.
            catalog_database: Catalog inventory and transactional deletion port.
            item_batch_size: Maximum keys in each database delete batch.
            page_size: Maximum catalog Items loaded for each inventory page.
            concurrency: Maximum simultaneous mounted-file checks.
            spool_memory_bytes: Missing-key bytes retained in memory before
                spilling to a temporary file.
            review: Collect retirements for review in a protected local deployment.

        """
        self.source_root = source_root
        self.catalog_database = catalog_database
        self.item_batch_size = item_batch_size
        self.page_size = page_size
        self.concurrency = concurrency
        self.spool_memory_bytes = spool_memory_bytes
        self.review = review

    async def reconcile(
        self,
        status: ReconciliationStatus,
        *,
        protected_paths: tuple[Path, ...] = (),
        source_paths: tuple[Path, ...] = (),
        verify_source: Callable[[], Awaitable[None]] | None = None,
    ) -> int:
        """Verify source Assets and delete only proven stale Items.

        Args:
            status: Mutable reconciliation progress owned by the active scan.
            protected_paths: Failed descriptor/directory paths whose records remain.
            source_paths: Current folders for descriptors and reviewed removals.
            verify_source: Optional share check immediately before deletion.

        Returns:
            Number of catalog Items removed. Any verification or deletion
            failure is captured in ``status`` and returns zero.
        """
        status.state = "checking"
        restrict_assets = self.review is not None
        try:
            mount_signature = await asyncio.to_thread(
                source_signature,
                self.source_root,
            )
            with tempfile.SpooledTemporaryFile(
                max_size=self.spool_memory_bytes,
                mode="w+t",
                encoding="utf-8",
            ) as missing_items:
                async for item_page in self.catalog_database.scanner_item_pages(
                    SCAN_COLLECTION_IDENTIFIERS,
                    self.page_size,
                ):
                    for item_group in batched(
                        item_page,
                        self.concurrency,
                    ):
                        availability = await asyncio.gather(
                            *(
                                asyncio.to_thread(
                                    catalog_item_is_missing,
                                    item,
                                    self.source_root,
                                    protected_paths,
                                    source_paths,
                                    restrict_assets,
                                )
                                for item in item_group
                            )
                        )
                        for item, is_missing in zip(
                            item_group,
                            availability,
                            strict=True,
                        ):
                            status.checked += 1
                            if self.review and item.collection == TEMPORAL_COLLECTION_ID:
                                current = self.review.temporal.get(item.asset_hrefs[0])
                                if current is not None and current != item.item_id:
                                    self.review.replaced.add((item.collection, item.item_id))
                            if is_missing:
                                status.missing += 1
                                missing_items.write(json.dumps([
                                    item.collection,
                                    item.item_id,
                                ]))
                                missing_items.write("\n")

                if await asyncio.to_thread(
                    source_signature,
                    self.source_root,
                ) != mount_signature:
                    raise OSError(
                        "The mounted scan source changed during reconciliation"
                    )

                if verify_source is not None:
                    await verify_source()
                missing_items.seek(0)
                batches = missing_item_batches(missing_items, self.item_batch_size)
                if self.review is not None:
                    for batch in batches:
                        self.review.missing.update(batch)
                else:
                    status.state = "deleting"
                    status.removed = await self.catalog_database.delete_item_batches(batches)
            status.state = "completed"
        except Exception as error:
            status.state = "failed"
            status.error = str(error)
        return status.removed


def catalog_item_is_missing(
    item: CatalogItemSource,
    source_root: Path,
    protected_paths: tuple[Path, ...] = (),
    source_paths: tuple[Path, ...] = (),
    restrict_assets: bool = False,
) -> bool:
    """Check whether any required Asset is absent from the mounted source.

    Args:
        item: Catalog Item source locations to inspect.
        source_root: Root of the mounted source tree.
        protected_paths: Failed descriptor/directory paths retained this scan.
        source_paths: Current scan directories; no scope restriction when empty.
        restrict_assets: Apply the folder boundaries to all mounted files for
            reviewed removal. Ordinary scans apply them only to descriptors.

    Returns:
        Whether at least one required source Asset is missing.

    Raises:
        ValueError: If an Asset location is outside the mounted source.
        OSError: If an Asset exists but is not a mounted file.
    """
    if item.descriptor is not None:
        descriptor_path = source_path_from_relative(
            source_root, item.descriptor.relative_path
        )
        if any(
            descriptor_path.is_relative_to(path.resolve()) for path in protected_paths
        ):
            return False
        if source_paths and not any(
            descriptor_path.is_relative_to(path.resolve()) for path in source_paths
        ):
            return False
        try:
            descriptor_path.stat()
        except FileNotFoundError:
            if item.descriptor.kind == "nonspatial":
                return True
        else:
            # Admission owns replacement errors. An existing descriptor retains
            # its last good record until a complete replacement is published.
            return False
    resolved_source_root = source_root.resolve()
    mount_uri = urlsplit(resolved_source_root.as_uri())
    mount_uri_path = unquote(mount_uri.path).rstrip("/")
    is_missing = False
    for asset_href in item.asset_hrefs:
        asset_uri = urlsplit(asset_href)
        asset_uri_path = unquote(asset_uri.path)
        if (
            asset_uri.scheme != "file"
            or asset_uri.netloc != mount_uri.netloc
            or asset_uri.query
            or asset_uri.fragment
            or not asset_uri_path.startswith(f"{mount_uri_path}/")
        ):
            raise ValueError(
                f"{item.collection}/{item.item_id} has an Asset outside the scan mount"
            )
        relative_path = Path(asset_uri_path[len(mount_uri_path) + 1 :])
        candidate = resolved_source_root / relative_path
        if relative_path.is_absolute() or ".." in relative_path.parts:
            raise ValueError("Invalid mounted source path")
        if restrict_assets:
            if any(candidate.is_relative_to(path.resolve()) for path in protected_paths):
                return False
            if source_paths and not any(
                candidate.is_relative_to(path.resolve()) for path in source_paths
            ):
                return False
        try:
            source_path = (source_root / relative_path).resolve(strict=True)
        except FileNotFoundError:
            if restrict_assets and candidate.resolve() != candidate:
                raise OSError("A missing source passes through a symbolic link")
            is_missing = True
            continue
        if not source_path.is_relative_to(resolved_source_root) or not (
            source_path.is_dir()
            if item.item_id.startswith("file-geodatabase-")
            else source_path.is_file()
        ):
            raise OSError(
                f"{item.collection}/{item.item_id} source Asset is not a mounted file"
            )
    return is_missing


def source_signature(source_root: Path) -> tuple[int, int]:
    """Identify the mounted root before the destructive phase begins.

    Args:
        source_root: Root of the mounted source tree.

    Returns:
        Device and inode identifiers for the mounted root.

    Raises:
        OSError: If the root cannot be inspected.
    """
    file_status = source_root.stat()
    return file_status.st_dev, file_status.st_ino


def missing_item_batches(
    missing_items: Iterable[str],
    batch_size: int,
) -> Iterable[list[tuple[str, str]]]:
    """Decode spooled missing keys into bounded database batches.

    Args:
        missing_items: JSON-encoded Collection and Item identifier pairs.
        batch_size: Maximum number of keys per batch.

    Yields:
        Bounded batches of Collection and Item identifier pairs.
    """
    batch: list[tuple[str, str]] = []
    for line in missing_items:
        collection, item_id = json.loads(line)
        batch.append((collection, item_id))
        if len(batch) == batch_size:
            yield batch
            batch = []
    if batch:
        yield batch

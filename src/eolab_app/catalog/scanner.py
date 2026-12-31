"""Single-active-scan coordinator expressed as named pipeline phases."""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import AbstractContextManager, nullcontext
from datetime import datetime, timezone
from pathlib import Path
from time import perf_counter
from typing import Any

from eolab_app.catalog.collections import (
    SCAN_COLLECTION_IDENTIFIERS,
    SCAN_COLLECTIONS,
    TEMPORAL_COLLECTION_ID,
)
from eolab_app.catalog.discovery import FilesystemDatasetDiscovery
from eolab_app.catalog.handlers import (
    DatasetHandlerRegistry,
    create_default_dataset_handler_registry,
)
from eolab_app.catalog.metadata import MetadataPipeline, run_catalog_read
from eolab_app.catalog.models import (
    DatasetCandidate,
    DescriptorSource,
    DatasetMetadataResult,
    ScanError,
    ScanState,
    ScanStatus,
)
from eolab_app.catalog.ports import (
    CatalogDatabase,
    CatalogReconciler,
    CatalogWriter,
    CatalogWriteSession,
    DatasetDiscovery,
    DatasetItemFinalizer,
    DatasetMetadataReader,
)
from eolab_app.catalog.reconciliation import (
    MissingItemReconciler,
    RemovalPlan,
    catalog_item_is_missing,
)
from eolab_app.source_files import finish_source_task
from eolab_jobs.scheduling import RequestSlots, RequestSchedulerUnavailable
from eolab_app.catalog.descriptors import (
    DESCRIPTOR_SOURCE_KEY,
    publish_descriptor_assets,
    source_path_from_relative,
)

DEFAULT_SCAN_ERROR_DETAIL_LIMIT = 100
LOGGER = logging.getLogger(__name__)


class ScanManager:
    """Own one in-process scan and coordinate its explicit phases."""

    def __init__(
        self,
        source_root: Path,
        source_paths: tuple[Path, ...],
        catalog_writer: CatalogWriter,
        catalog_database: CatalogDatabase,
        slots: RequestSlots,
        catalog_writer_count: int,
        item_batch_size: int,
        *,
        dataset_handlers: DatasetHandlerRegistry | None = None,
        discovery: DatasetDiscovery | None = None,
        metadata_pipeline: DatasetMetadataReader | None = None,
        item_finalizer: DatasetItemFinalizer | None = None,
        reconciler: CatalogReconciler | None = None,
        verify_source: Callable[[], Awaitable[None]] | None = None,
        scan_completed: Callable[[], Awaitable[None]] | None = None,
        removal_plan: RemovalPlan | None = None,
        items_updated: (
            Callable[[tuple[tuple[str, str], ...]], Awaitable[None]] | None
        ) = None,
        catalog_changes: Callable[[], AbstractContextManager[None]] = nullcontext,
        error_detail_limit: int = DEFAULT_SCAN_ERROR_DETAIL_LIMIT,
    ) -> None:
        """Configure the scanner and its bounded phase collaborators.

        Args:
            source_root: Root of the mounted source tree.
            source_paths: Directories within the mount to scan.
            catalog_writer: STAC Transactions writer port.
            catalog_database: Direct catalog database port.
            slots: Shared worker capacity for background discovery and extraction.
            catalog_writer_count: Concurrent catalog writes.
            item_batch_size: Maximum Items per bulk write or delete batch.
            dataset_handlers: Optional explicit handler registry shared by
                default discovery and metadata extraction.
            discovery: Optional filesystem discovery collaborator.
            metadata_pipeline: Optional metadata extraction collaborator.
            item_finalizer: Optional external assessment collaborator applied
                after extraction and before persistence.
            reconciler: Optional destructive reconciliation collaborator.
            verify_source: Optional check of the expected share and scan folders
                before discovery and destructive Catalog changes.
            scan_completed: Optional notification after successful reconciliation.
            removal_plan: Defer all retirements until the entire protected scan succeeds.
            items_updated: Optional callback receiving Collection and Item IDs
                written or retired after successful publication, for refreshing
                dependent caches.
            catalog_changes: Scope covering all writes, reconciliation and
                cleanup, including partial changes during a failed scan.
            error_detail_limit: Maximum individual failure details retained in
                the public scan status.

        """
        self.source_root = source_root
        self.source_paths = source_paths
        self.catalog_writer = catalog_writer
        self.catalog_database = catalog_database
        self.slots = slots
        self.catalog_writer_count = catalog_writer_count
        self.item_batch_size = item_batch_size
        self.error_detail_limit = error_detail_limit
        active_dataset_handlers = (
            dataset_handlers or create_default_dataset_handler_registry()
        )
        self.discovery = discovery or FilesystemDatasetDiscovery(
            source_root,
            source_paths,
            active_dataset_handlers,
        )
        self.metadata_pipeline = metadata_pipeline or MetadataPipeline(
            source_root,
            slots,
            item_batch_size * 2,
            active_dataset_handlers,
        )
        self.item_finalizer = item_finalizer
        self.items_updated = items_updated
        self.catalog_changes = catalog_changes
        self.verify_source = verify_source
        self.scan_completed = scan_completed
        self.removal_plan = removal_plan
        self.reconciler = reconciler or MissingItemReconciler(
            source_root,
            catalog_database,
            item_batch_size,
        )
        self._start_lock = asyncio.Lock()
        self._task: asyncio.Task[None] | None = None
        self._started_at_monotonic: float | None = None
        self._finished_at_monotonic: float | None = None
        self._status = self._new_status("not_started")

    def status(self) -> dict[str, Any]:
        """Return an isolated snapshot of current scan progress.

        Returns:
            Current public status with a live elapsed time.
        """
        status = self._status.as_public_dict()
        if self._started_at_monotonic is not None:
            elapsed_until = (
                perf_counter()
                if self._finished_at_monotonic is None
                else self._finished_at_monotonic
            )
            status["timing"]["elapsedSeconds"] = (
                elapsed_until - self._started_at_monotonic
            )
        return status

    async def start(self) -> dict[str, Any]:
        """Start a scan unless one is already running.

        Returns:
            Initial status for the newly started scan.

        Raises:
            RuntimeError: If a scan is already running.
        """
        async with self._start_lock:
            if self._task is not None and not self._task.done():
                raise RuntimeError("A dataset scan is already running")
            self._status = self._new_status("discovering")
            self._status.started_at = utc_now()
            self._started_at_monotonic = perf_counter()
            self._finished_at_monotonic = None
            self._task = asyncio.create_task(self._run())
            return self.status()

    async def close(self) -> None:
        """Cancel an active scan and wait for its native reads and catalog writes to exit."""
        async with self._start_lock:
            if self._task is None or self._task.done():
                return
            self._task.cancel()
            await finish_source_task(self._task)
            if self._task.cancelled():
                self._status.state = "failed"
                self._status.errors.append(
                    {"path": None, "error": "Scan stopped during application shutdown."}
                )
                if self._status.finished_at is None:
                    self._finish_status()

    async def _run(self) -> None:
        """Keep Catalog readers informed until all scan writes have stopped."""
        with self.catalog_changes():
            await self._scan()

    async def _scan(self) -> None:
        """Execute inventory, discovery, indexing, reconciliation, and cleanup."""
        reconciliation_task: asyncio.Task[int] | None = None
        try:
            if self.removal_plan:
                await self.removal_plan.start()
            existing_item_keys = await self._inventory_catalog()
            retained_sources = await self.catalog_database.descriptor_sources(
                SCAN_COLLECTION_IDENTIFIERS
            )
            if self.verify_source is not None:
                await self.verify_source()
            dataset_candidates, discovery_errors = await self._discover_datasets(
                retained_sources
            )
            protected_paths = tuple(
                self.source_root / error["path"]
                for error in discovery_errors
                if error["path"] is not None
            )
            self._record_discovery(dataset_candidates, discovery_errors)
            if self.verify_source is not None:
                if discovery_errors:
                    raise OSError(
                        "Cannot verify all datasets. Check the scan errors and retry "
                        "before removing missing Catalog items."
                    )
                await self.verify_source()

            async with self.catalog_writer.session() as catalog_session:
                await self._write_collections(catalog_session)
                # A protected scan must finish reading the share before absence
                # can authorize removal. Other scans retain concurrent cleanup.
                if self.verify_source is None:
                    reconciliation_task = asyncio.create_task(
                        self._reconcile_missing_items(protected_paths)
                    )
                if any(
                    candidate.item_key is not None for candidate in dataset_candidates
                ):
                    if reconciliation_task is not None:
                        await reconciliation_task
                    dataset_candidates = await self._reject_claimed_item_ids(
                        dataset_candidates
                    )
                await self._extract_and_write_items(
                    catalog_session,
                    dataset_candidates,
                    existing_item_keys,
                )

            if reconciliation_task is not None:
                await reconciliation_task
            else:
                await self._reconcile_missing_items(protected_paths)
                if self._status.reconciliation.state == "failed":
                    raise OSError(self._status.reconciliation.error)
            await self._invalidate_search_count_cache()
            if self.removal_plan:
                self.removal_plan.incomplete = self._status.failed > 0
                retired = await self.removal_plan.commit(self.removal_plan)
                self._status.reconciliation.removed = len(retired)
                if retired and self.items_updated:
                    await self.items_updated(retired)
            if self.scan_completed is not None:
                await self.scan_completed()
            self._status.state = "completed"
        except asyncio.CancelledError:
            if reconciliation_task is not None:
                reconciliation_task.cancel()
                await finish_source_task(reconciliation_task)
            raise
        except Exception as error:
            await self._record_scan_failure(error, reconciliation_task)
        finally:
            self._finish_status()

    async def _reject_claimed_item_ids(
        self, candidates: list[DatasetCandidate]
    ) -> list[DatasetCandidate]:
        """Keep declared IDs from overwriting other retained source directories.

        Args:
            candidates: Discovered datasets with locally unique declared IDs.

        Returns:
            Candidates whose IDs are unclaimed or belong to the same source.
            Conflicts are recorded as dataset errors. When cleanup is deferred,
            a moved dataset may reclaim its ID only if its old source is missing.

        Raises:
            Exception: If the catalog inventory or a previous source cannot be checked.
        """
        declared = {
            candidate.item_key: candidate
            for candidate in candidates
            if candidate.item_key is not None
        }
        collections = tuple(sorted({key[0] for key in declared}))
        rejected: set[tuple[str, str]] = set()
        async for page in self.catalog_database.scanner_item_pages(
            collections, self.item_batch_size
        ):
            for source in page:
                key = (source.collection, source.item_id)
                candidate = declared.get(key)
                if candidate is not None and candidate.path.resolve().as_uri() not in (
                    (
                        source_path_from_relative(
                            self.source_root, source.descriptor.relative_path
                        ).as_uri(),
                    )
                    if source.descriptor is not None
                    else source.asset_hrefs
                ):
                    if self.verify_source is not None and await asyncio.to_thread(
                        catalog_item_is_missing,
                        source,
                        self.source_root,
                        source_paths=self.source_paths,
                        restrict_assets=self.removal_plan is not None,
                    ):
                        # The upsert replaces the old location without a delete gap.
                        continue
                    self._record_dataset_error(
                        candidate.path,
                        f"Catalog Item {'/'.join(key)} already belongs to another "
                        "dataset directory; choose a unique descriptor id",
                    )
                    rejected.add(key)
        return [
            candidate for candidate in candidates if candidate.item_key not in rejected
        ]

    async def _inventory_catalog(self) -> set[tuple[str, str]]:
        """Capture scanner-owned Item identities before catalog writes.

        Returns:
            Existing Collection and Item identifier pairs.

        Raises:
            Exception: Propagates failures from the catalog database port.
        """
        phase_started = perf_counter()
        try:
            return await self.catalog_database.existing_item_keys(
                SCAN_COLLECTION_IDENTIFIERS
            )
        finally:
            self._status.timing.catalog_inventory_seconds = (
                perf_counter() - phase_started
            )

    async def _discover_datasets(
        self,
        retained_sources: tuple[DescriptorSource, ...],
    ) -> tuple[list[DatasetCandidate], list[ScanError]]:
        """Run deterministic filesystem discovery off the event loop.

        Args:
            retained_sources: Last admitted ownership for invalid/unscanned sidecars.

        Returns:
            Discovered datasets and bounded-path traversal errors.

        Raises:
            Exception: Propagates discovery failures outside tolerated walk
                errors.
        """
        phase_started = perf_counter()
        try:
            return await run_catalog_read(
                self.slots,
                "catalog.discovery.v1",
                self.discovery.discover,
                retained_sources,
                background=True,
            )
        finally:
            self._status.timing.discovery_seconds = perf_counter() - phase_started

    def _record_discovery(
        self,
        dataset_candidates: list[DatasetCandidate],
        discovery_errors: list[ScanError],
    ) -> None:
        """Advance status from discovery into metadata scanning.

        Args:
            dataset_candidates: Complete discovered dataset inventory.
            discovery_errors: Directory-walk failures to record.
        """
        self._status.discovered = len(dataset_candidates)
        self._status.failed = len(discovery_errors)
        self._status.errors.extend(discovery_errors[: self.error_detail_limit])
        self._status.errors_truncated = (
            len(discovery_errors) > self.error_detail_limit
        )
        self._status.state = "scanning"

    async def _write_collections(
        self,
        catalog_session: CatalogWriteSession,
    ) -> None:
        """Upsert all scanner-owned Collections.

        Args:
            catalog_session: Open STAC Transactions session.

        Raises:
            Exception: Propagates catalog writer failures.
        """
        phase_started = perf_counter()
        try:
            for collection in SCAN_COLLECTIONS:
                await catalog_session.upsert_collection(collection)
        finally:
            self._status.timing.catalog_write_seconds += (
                perf_counter() - phase_started
            )

    async def _extract_and_write_items(
        self,
        catalog_session: CatalogWriteSession,
        dataset_candidates: list[DatasetCandidate],
        existing_item_keys: set[tuple[str, str]],
    ) -> None:
        """Consume metadata results and issue bounded concurrent bulk writes.

        Args:
            catalog_session: Open STAC Transactions session.
            dataset_candidates: Datasets awaiting metadata extraction.
            existing_item_keys: Pre-scan catalog inventory.

        Raises:
            Exception: Propagates pipeline or catalog writer failures after
                cancelling sibling writes.
        """
        pending_items_by_collection: dict[str, list[dict[str, Any]]] = {
            collection_identifier: []
            for collection_identifier in SCAN_COLLECTION_IDENTIFIERS
        }
        catalog_write_tasks: set[asyncio.Task[None]] = set()
        published_descriptors: dict[str, set[tuple[str, str]]] = {}
        attached_sources: set[str] = set()
        metadata_results = aiter(self.metadata_pipeline.results(dataset_candidates))
        try:
            while True:
                self._raise_completed_catalog_writes(catalog_write_tasks)
                phase_started = perf_counter()
                try:
                    metadata_result = await anext(metadata_results)
                except StopAsyncIteration:
                    self._status.timing.metadata_result_wait_seconds += (
                        perf_counter() - phase_started
                    )
                    break
                self._status.timing.metadata_result_wait_seconds += (
                    perf_counter() - phase_started
                )
                self._record_metadata_result(metadata_result)
                if metadata_result.error is not None:
                    continue

                finalized_items: list[dict[str, Any]] = []
                try:
                    for extracted_item in metadata_result.items:
                        finalized_items.append(
                            await self.item_finalizer.finalize(extracted_item)
                            if self.item_finalizer is not None
                            else extracted_item
                        )
                except Exception as error:
                    self._record_dataset_error(metadata_result.path, str(error))
                    continue

                for item in finalized_items:
                    item = publish_descriptor_assets(item)
                    ownership = item["assets"].get(DESCRIPTOR_SOURCE_KEY)
                    if ownership is not None:
                        published_descriptors.setdefault(
                            ownership["relative_path"], set()
                        ).add((item["collection"], item["id"]))
                        attached_sources.update(
                            {
                                source_path_from_relative(
                                    self.source_root, path
                                ).as_uri()
                                for path in ownership["claimed_paths"]
                                if path != ownership["primary_relative_path"]
                            }
                        )
                    pending_items = pending_items_by_collection[item["collection"]]
                    pending_items.append(item)
                    if len(pending_items) == self.item_batch_size:
                        self._schedule_item_write(
                            catalog_write_tasks,
                            catalog_session,
                            pending_items,
                            existing_item_keys,
                        )
                        pending_items_by_collection[item["collection"]] = []
                        await self._enforce_catalog_writer_limit(catalog_write_tasks)

            for pending_items in pending_items_by_collection.values():
                if pending_items:
                    self._schedule_item_write(
                        catalog_write_tasks,
                        catalog_session,
                        pending_items,
                        existing_item_keys,
                    )
                    await self._enforce_catalog_writer_limit(catalog_write_tasks)

            if catalog_write_tasks:
                await asyncio.wait(catalog_write_tasks)
                self._raise_completed_catalog_writes(catalog_write_tasks)
            if self.verify_source is not None:
                await self.verify_source()
                if self._status.failed:
                    raise OSError(
                        "Some datasets could not be indexed. Check the scan errors "
                        "and scan again. Cleanup was skipped."
                    )
            await self._retire_descriptor_items(published_descriptors, attached_sources)
        finally:
            await metadata_results.aclose()
            for catalog_write_task in catalog_write_tasks:
                catalog_write_task.cancel()
            await asyncio.gather(
                *catalog_write_tasks,
                return_exceptions=True,
            )

    async def _retire_descriptor_items(
        self,
        published: dict[str, set[tuple[str, str]]],
        attached_sources: set[str],
    ) -> None:
        """Retire replaced ownership only after all admitted Items were written.

        Args:
            published: Successful mount-relative descriptors and their complete current Item keys.
            attached_sources: Local supporting files now represented only as Assets.

        Raises:
            Exception: If catalog inventory or transactional retirement fails.
        """
        if not published:
            return
        retired: list[tuple[str, str]] = []
        async for page in self.catalog_database.scanner_item_pages(
            SCAN_COLLECTION_IDENTIFIERS, self.item_batch_size
        ):
            for source in page:
                key = (source.collection, source.item_id)
                owner = source.descriptor
                if (
                    owner is not None
                    and owner.relative_path in published
                    and key not in published[owner.relative_path]
                ):
                    retired.append(key)
                elif (
                    owner is None
                    and source.collection != TEMPORAL_COLLECTION_ID
                    and source.asset_hrefs
                    and source.asset_hrefs[0] in attached_sources
                ):
                    retired.append(key)
        if retired:
            if self.removal_plan:
                self.removal_plan.replaced.update(retired)
                return
            if self.verify_source is not None:
                await self.verify_source()
            await self.catalog_database.delete_item_batches(
                retired[index : index + self.item_batch_size]
                for index in range(0, len(retired), self.item_batch_size)
            )
            if self.items_updated is not None:
                await self.items_updated(tuple(retired))

    def _record_metadata_result(
        self,
        metadata_result: DatasetMetadataResult,
    ) -> None:
        """Accumulate one worker result into the active typed status.

        Args:
            metadata_result: Completed dataset metadata operation.
        """
        self._status.timing.metadata_worker_seconds += (
            metadata_result.elapsed_seconds
        )
        self._status.timing.metadata_processing_seconds += (
            metadata_result.processing_seconds
        )
        self._status.timing.metadata_io_wait_seconds += max(
            metadata_result.elapsed_seconds - metadata_result.processing_seconds,
            0,
        )
        relative_path = metadata_result.path.relative_to(
            self.source_root
        ).as_posix()
        self._status.current_file = relative_path
        self._status.processed += 1
        self._status.items_produced += len(metadata_result.items)
        if metadata_result.error is None:
            return
        self._record_dataset_error(metadata_result.path, metadata_result.error)

    def _record_dataset_error(self, dataset_path: Path, error: str) -> None:
        """Record one bounded source-dataset failure.

        Args:
            dataset_path: Dataset whose metadata or finalization failed.
            error: Browser-safe failure detail.
        """
        self._status.failed += 1
        if len(self._status.errors) < self.error_detail_limit:
            self._status.errors.append({
                "path": dataset_path.relative_to(
                    self.source_root
                ).as_posix(),
                "error": error,
            })
        else:
            self._status.errors_truncated = True

    def _schedule_item_write(
        self,
        catalog_write_tasks: set[asyncio.Task[None]],
        catalog_session: CatalogWriteSession,
        items: list[dict[str, Any]],
        existing_item_keys: set[tuple[str, str]],
    ) -> None:
        """Add one single-Collection Item batch to the active write set.

        Args:
            catalog_write_tasks: Mutable set of active writes.
            catalog_session: Open STAC Transactions session.
            items: Complete nonempty Item batch.
            existing_item_keys: Pre-scan catalog inventory.
        """
        catalog_write_tasks.add(asyncio.create_task(
            self._upsert_items(
                catalog_session,
                items,
                existing_item_keys,
            )
        ))

    @staticmethod
    def _raise_completed_catalog_writes(
        catalog_write_tasks: set[asyncio.Task[None]],
    ) -> None:
        """Remove completed writes and propagate their first failure.

        Args:
            catalog_write_tasks: Mutable set of active writes.

        Raises:
            Exception: Propagates a completed catalog write failure.
        """
        completed_writes = {
            task for task in catalog_write_tasks if task.done()
        }
        for completed_write in completed_writes:
            catalog_write_tasks.remove(completed_write)
            completed_write.result()

    async def _enforce_catalog_writer_limit(
        self,
        catalog_write_tasks: set[asyncio.Task[None]],
    ) -> None:
        """Wait for a write when all configured slots are occupied.

        Args:
            catalog_write_tasks: Active catalog-write tasks.

        Raises:
            Exception: Propagates a completed catalog write failure.
        """
        if len(catalog_write_tasks) < self.catalog_writer_count:
            return
        await asyncio.wait(
            catalog_write_tasks,
            return_when=asyncio.FIRST_COMPLETED,
        )
        self._raise_completed_catalog_writes(catalog_write_tasks)

    async def _upsert_items(
        self,
        catalog_session: CatalogWriteSession,
        items: list[dict[str, Any]],
        existing_item_keys: set[tuple[str, str]],
    ) -> None:
        """Publish a batch, retire replaced temporal IDs, and refresh consumers.

        Args:
            catalog_session: Open STAC write session.
            items: Nonempty batch belonging to one Collection.
            existing_item_keys: Catalog inventory captured before the scan.

        Raises:
            Exception: Propagates publication, retirement or callback failures.
        """
        phase_started = perf_counter()
        retired_keys: tuple[tuple[str, str], ...] = ()
        try:
            if self.verify_source is not None:
                await self.verify_source()
            await catalog_session.upsert_items(items)
            self._status.indexed += len(items)
            self._status.already_in_catalog += sum(
                (item["collection"], item["id"]) in existing_item_keys for item in items
            )
            if self.removal_plan and items[0]["collection"] == TEMPORAL_COLLECTION_ID:
                self.removal_plan.temporal.update(
                    (item["assets"]["eolab:temporal-source"]["href"], item["id"])
                    for item in items
                )
            elif items[0]["collection"] == TEMPORAL_COLLECTION_ID:
                if self.verify_source is not None:
                    await self.verify_source()
                retired_keys = (
                    await self.catalog_database.delete_replaced_temporal_items(items)
                )
        finally:
            self._status.timing.catalog_write_seconds += perf_counter() - phase_started
        if self.items_updated is not None:
            await self.items_updated(
                tuple((item["collection"], item["id"]) for item in items) + retired_keys
            )

    async def _reconcile_missing_items(self, protected_paths: tuple[Path, ...]) -> int:
        """Run destructive reconciliation and record phase duration.

        Args:
            protected_paths: Failed descriptor/directory paths retained this scan.

        Returns:
            Number of Items removed, or zero after a captured failure.
        """
        phase_started = perf_counter()
        try:
            return await self.reconciler.reconcile(
                self._status.reconciliation,
                protected_paths=protected_paths,
                source_paths=self.source_paths,
                verify_source=self.verify_source,
            )
        finally:
            self._status.timing.reconciliation_seconds = perf_counter() - phase_started

    async def _invalidate_search_count_cache(self) -> None:
        """Invalidate pgSTAC search counts and record phase duration.

        Raises:
            Exception: Propagates a catalog database failure.
        """
        phase_started = perf_counter()
        try:
            await self.catalog_database.invalidate_search_count_cache()
        finally:
            self._status.timing.cache_invalidation_seconds = (
                perf_counter() - phase_started
            )

    async def _record_scan_failure(
        self,
        error: Exception,
        reconciliation_task: asyncio.Task[int] | None,
    ) -> None:
        """Finish cleanup and publish the primary failure even if cleanup fails.

        Cleanup failures are logged and retained separately in the public status.
        The scan becomes terminal only after overlapping cleanup finishes.

        Args:
            error: Failure that stopped the primary scan pipeline.
            reconciliation_task: Concurrent cleanup task, if it was started.
        """
        LOGGER.error(
            "Catalog scan stopped unexpectedly: scan_id=%s error_type=%s",
            self._status.id,
            type(error).__name__,
            exc_info=(type(error), error, error.__traceback__),
        )
        self._status.errors.append(
            {
                "path": None,
                "error": (
                    "Scan stopped: the job scheduler is unavailable. Try scanning again shortly."
                    if isinstance(error, RequestSchedulerUnavailable)
                    else f"Scan stopped: {error}"
                ),
            }
        )
        try:
            removed_items = 0
            if reconciliation_task is not None:
                removed_items = await reconciliation_task
            if removed_items or (
                self.verify_source is not None and self._status.indexed
            ):
                await self.catalog_database.invalidate_search_count_cache()
        except Exception as cleanup_error:
            LOGGER.exception(
                "Catalog scan cleanup failed: scan_id=%s error_type=%s",
                self._status.id,
                type(cleanup_error).__name__,
            )
            self._status.errors.append(
                {
                    "path": None,
                    "error": f"Scan cleanup failed: {cleanup_error}",
                }
            )
        finally:
            self._status.state = "failed"

    def _finish_status(self) -> None:
        """Record terminal timestamps and clear transient file progress."""
        self._status.current_file = None
        self._status.finished_at = utc_now()
        self._finished_at_monotonic = perf_counter()
        if self._started_at_monotonic is not None:
            self._status.timing.elapsed_seconds = (
                self._finished_at_monotonic - self._started_at_monotonic
            )

    def _new_status(self, state: ScanState) -> ScanStatus:
        """Create typed empty status for one scan run.

        Args:
            state: Initial scanner state.

        Returns:
            Mutable status owned exclusively by the new scan.
        """
        return ScanStatus(
            state=state,
            worker_count=self.slots.worker_count,
            writer_count=self.catalog_writer_count,
            batch_size=self.item_batch_size,
        )


def utc_now() -> str:
    """Return the current UTC time in STAC timestamp form.

    Returns:
        ISO 8601 timestamp ending in ``Z``.
    """
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

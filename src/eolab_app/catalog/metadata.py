"""Bounded process-pool metadata extraction pipeline."""

import asyncio
from collections.abc import AsyncIterator, Callable
from concurrent.futures import Executor, ProcessPoolExecutor
from multiprocessing import get_context
import os
from pathlib import Path
from time import perf_counter, process_time
from typing import Any, TypeVar

from eolab_app.catalog.handlers import (
    DatasetHandlerRegistry,
    create_default_dataset_handler_registry,
)
from eolab_app.catalog.models import DatasetCandidate, DatasetMetadataResult
from eolab_app.catalog.folder_access import apply_folder_access, has_restricted_tree
from eolab_app.catalog.descriptor_contract import NONSPATIAL_COLLECTION_ID
from eolab_app.execution.bounded_process import stop_if_parent_dies
from eolab_app.execution.request_workers import run_worker_read
from eolab_app.source_files import finish_source_task
from eolab_jobs.scheduling import RequestSlots, Urgency

MetadataExecutorFactory = Callable[[int], Executor]
_Result = TypeVar("_Result")


async def run_catalog_read(
    slots: RequestSlots,
    operation: str,
    read: Callable[..., _Result],
    *args: Any,
    fallback_executor: Callable[[], Executor] | None = None,
    background: bool = False,
) -> _Result:
    """Run a native Catalog source read after admission and hold the slot through exit.

    Args:
        slots: Capacity shared with Processing and interactive readers.
        operation: Trusted operation name recorded by the scheduler.
        read: Synchronous discovery or metadata builder.
        *args: Original authorized inputs for the reader.
        fallback_executor: Supply the scan's isolated pool for slots without an
            assigned reader.
        background: Attribute a scan to the Catalog system group at background priority.
            A selected-item rebuild uses the caller's interactive browser group.

    Returns:
        The reader's original result.

    Raises:
        RequestSchedulerUnavailable: If the scheduler cannot confirm admission or exit.
        asyncio.CancelledError: After any submitted reader has stopped using its source.
        Exception: Propagates submission or native reader failures.
    """
    async with slots.acquire(
        operation,
        None,
        urgency=Urgency.BACKGROUND if background else Urgency.INTERACTIVE,
        scheduling_group="system:catalog" if background else None,
    ):
        work = asyncio.create_task(
            run_worker_read(read, *args, fallback_executor=fallback_executor)
        )
        try:
            return await asyncio.shield(work)
        finally:
            await finish_source_task(work)


class MetadataPipeline:
    """Stream per-dataset metadata through bounded worker queues."""

    def __init__(
        self,
        source_root: Path,
        slots: RequestSlots,
        result_queue_size: int,
        dataset_handlers: DatasetHandlerRegistry,
        executor_factory: MetadataExecutorFactory | None = None,
    ) -> None:
        """Configure metadata extraction.

        Args:
            source_root: Root of the mounted source tree.
            slots: Shared capacity for each submitted native read. Its worker count
                also bounds the pool and the number of queued candidates.
            result_queue_size: Maximum completed results awaiting consumption.
            dataset_handlers: Explicit registry used for candidate dispatch.
            executor_factory: Creates a scan-owned pool only if an admitted slot
                has no reader. The default spawns isolated processes.

        """
        self.source_root = source_root
        self.slots = slots
        self.result_queue_size = result_queue_size
        self.dataset_handlers = dataset_handlers
        self.executor_factory = executor_factory or create_metadata_executor

    async def results(
        self,
        dataset_candidates: list[DatasetCandidate],
    ) -> AsyncIterator[DatasetMetadataResult]:
        """Yield metadata results and propagate failures after worker cleanup.

        Producer and worker failures interrupt queue consumption. Closing or
        cancelling the iterator waits for owned native work to exit before
        releasing the executor.

        Args:
            dataset_candidates: Deterministically ordered datasets to inspect.

        Yields:
            One success or captured per-dataset failure for every candidate.

        Raises:
            Exception: If a producer, worker or executor fails outside an individual
                dataset builder call.
        """
        worker_count = self.slots.worker_count
        path_queue: asyncio.Queue[DatasetCandidate | None] = asyncio.Queue(
            maxsize=worker_count * 2
        )
        result_queue: asyncio.Queue[DatasetMetadataResult | None] = asyncio.Queue(
            maxsize=self.result_queue_size
        )
        scan_executor: Executor | None = None

        def get_scan_executor() -> Executor:
            """Return this scan's fallback pool, creating it on its first read."""
            nonlocal scan_executor
            if scan_executor is None:
                scan_executor = self.executor_factory(worker_count)
            return scan_executor

        check_folder_access = await asyncio.to_thread(has_restricted_tree, self.source_root)
        path_producer = asyncio.create_task(
            enqueue_dataset_candidates(
                dataset_candidates,
                path_queue,
                worker_count,
            )
        )
        metadata_workers = [
            asyncio.create_task(
                read_dataset_metadata(
                    self.slots,
                    self.source_root,
                    path_queue,
                    result_queue,
                    get_scan_executor,
                    self.dataset_handlers,
                    check_folder_access,
                )
            )
            for _ in range(worker_count)
        ]
        active_tasks = {path_producer, *metadata_workers}
        next_result = asyncio.create_task(result_queue.get())
        completed_workers = 0
        try:
            while completed_workers < worker_count:
                completed_tasks, _ = await asyncio.wait(
                    {next_result, *active_tasks},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for completed_task in completed_tasks & active_tasks:
                    completed_task.result()
                    active_tasks.remove(completed_task)
                if next_result not in completed_tasks:
                    continue
                metadata_result = next_result.result()
                if metadata_result is None:
                    completed_workers += 1
                else:
                    yield metadata_result
                if completed_workers < worker_count:
                    next_result = asyncio.create_task(result_queue.get())
            await asyncio.gather(path_producer, *metadata_workers)
        finally:
            next_result.cancel()
            path_producer.cancel()
            for metadata_worker in metadata_workers:
                metadata_worker.cancel()
            await finish_source_task(
                asyncio.gather(
                    next_result, path_producer, *metadata_workers, return_exceptions=True
                )
            )
            if scan_executor is not None:
                closing = asyncio.create_task(
                    asyncio.to_thread(
                        scan_executor.shutdown, wait=True, cancel_futures=True
                    )
                )
                try:
                    await asyncio.shield(closing)
                finally:
                    await finish_source_task(closing)


async def enqueue_dataset_candidates(
    dataset_candidates: list[DatasetCandidate],
    path_queue: asyncio.Queue[DatasetCandidate | None],
    metadata_worker_count: int,
) -> None:
    """Feed discovered datasets to a bounded metadata-work queue.

    Args:
        dataset_candidates: Datasets awaiting metadata extraction.
        path_queue: Bounded worker input queue.
        metadata_worker_count: Number of completion sentinels to enqueue.
    """
    for dataset_candidate in dataset_candidates:
        await path_queue.put(dataset_candidate)
    for _ in range(metadata_worker_count):
        await path_queue.put(None)


async def read_dataset_metadata(
    slots: RequestSlots,
    source_root: Path,
    path_queue: asyncio.Queue[DatasetCandidate | None],
    result_queue: asyncio.Queue[DatasetMetadataResult | None],
    get_scan_executor: Callable[[], Executor],
    dataset_handlers: DatasetHandlerRegistry,
    check_folder_access: bool,
) -> None:
    """Read dataset metadata until the producer signals completion.

    Args:
        slots: Shared capacity acquired for each individual candidate.
        source_root: Root of the mounted source tree.
        path_queue: Bounded worker input queue.
        result_queue: Bounded metadata result queue.
        get_scan_executor: Supply the scan's fallback pool if a slot has no reader.
        dataset_handlers: Explicit registry used for candidate dispatch.
        check_folder_access: Whether the mount contained the restricted tree at discovery.
    """
    while (dataset_candidate := await path_queue.get()) is not None:
        metadata_result = await run_catalog_read(
            slots,
            "catalog.metadata.v1",
            build_dataset_metadata,
            source_root,
            dataset_candidate,
            dataset_handlers,
            check_folder_access,
            fallback_executor=get_scan_executor,
            background=True,
        )
        await result_queue.put(metadata_result)
    await result_queue.put(None)


def build_dataset_metadata(
    source_root: Path,
    dataset_candidate: DatasetCandidate,
    dataset_handlers: DatasetHandlerRegistry | None = None,
    check_folder_access: bool = True,
) -> DatasetMetadataResult:
    """Build zero or more Items while measuring worker CPU and elapsed time.

    Args:
        source_root: Root of the mounted source tree.
        dataset_candidate: Dataset and any companion files to inspect.
        dataset_handlers: Explicit registry used for dispatch. The default is
            created for direct production calls and process-boundary tests.
        check_folder_access: Inspect guard ancestry unless discovery confirmed the
            reserved directory was absent for this scan. Direct reads inspect it.

    Returns:
        Items or per-dataset failure with worker timing.
    """
    elapsed_started = perf_counter()
    processing_started = process_time()
    dataset_path = dataset_candidate.path
    active_handlers = (
        dataset_handlers or create_default_dataset_handler_registry()
    )
    try:
        items = active_handlers.build_items(source_root, dataset_candidate)
        for item in items:
            if check_folder_access:
                apply_folder_access(source_root, dataset_path, item)
            if (
                item["geometry"] is None
                and item["collection"] != NONSPATIAL_COLLECTION_ID
            ):
                raise ValueError(
                    "Spatial dataset has no footprint; only explicitly described nonspatial Items may omit geometry"
                )
        error_message = None
    except Exception as error:
        items = ()
        error_message = str(error)
    elapsed_seconds = perf_counter() - elapsed_started
    return DatasetMetadataResult(
        path=dataset_path,
        items=items,
        error=error_message,
        elapsed_seconds=elapsed_seconds,
        processing_seconds=min(
            process_time() - processing_started,
            elapsed_seconds,
        ),
    )


def create_metadata_executor(worker_count: int) -> ProcessPoolExecutor:
    """Create isolated metadata workers without inheriting app threads.

    Args:
        worker_count: Number of worker processes.

    Returns:
        Spawn-based metadata executor.
    """
    return ProcessPoolExecutor(
        max_workers=worker_count,
        mp_context=get_context("spawn"),
        initializer=stop_if_parent_dies,
        initargs=(os.getpid(),),
    )

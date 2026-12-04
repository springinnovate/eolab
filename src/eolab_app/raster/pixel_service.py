"""Authorize raster pixel requests and hold shared capacity until their readers exit."""

import asyncio
from collections.abc import Callable

import rasterio

from eolab_app.execution.request_workers import run_worker_read
from eolab_app.raster.errors import RasterConflictError, RasterUpstreamError
from eolab_app.raster.models import CatalogPixelRequest, RasterPixel
from eolab_app.raster.pixel import read_raster_pixel
from eolab_app.raster.reader import RasterData
from eolab_app.raster.source_access import RasterReadSource, RasterSourceAccess
from eolab_app.raster.source_models import (
    RasterPixelSourceRequest,
    raster_source_reference,
)
from eolab_app.source_files import finish_source_task
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots

class RasterPixelService:
    """Read authorized raster cells using interactive worker capacity."""

    def __init__(
        self,
        source_access: RasterSourceAccess,
        read_slots: RequestSlots,
        pixel_reader: Callable[
            [RasterData, float, float], RasterPixel
        ] = read_raster_pixel,
    ) -> None:
        """Use the application's source authority and shared worker slots for pixel reads.

        Args:
            source_access: Resolves catalog and private sources for a short read.
            read_slots: Shared capacity claimed before opening the raster.
            pixel_reader: Synchronous function that reads one cell at a WGS 84 position.
        """
        self._source_access = source_access
        self._slots = read_slots
        self._pixel_reader = pixel_reader
        self._tasks: set[asyncio.Task[RasterPixel]] = set()

    async def get(
        self,
        request: CatalogPixelRequest | RasterPixelSourceRequest,
        owner: str | None = None,
        upload_owner: str | None = None,
    ) -> RasterPixel:
        """Authorize an original raster and wait for a shared slot to read one cell.

        Short reads take no file lease. A disconnected caller withdraws a queued
        request immediately. An already-started reader keeps its slot through exit.

        Args:
            request: Catalog or private source and WGS 84 position.
            owner: Server-derived session hash for a private source.
            upload_owner: Separate browser hash authorizing an uploaded raster.

        Returns:
            Band-one value and the source cell containing the requested coordinate.

        Raises:
            RasterFeatureError: If authorization, scheduling or reading fails.
            SourceFileError: If private ownership, expiry or file resolution fails.
        """
        source = await self._source_access.resolve(
            raster_source_reference(request), owner, upload_owner
        )
        started = asyncio.Event()
        task = asyncio.create_task(self._read_with_slot(source, request, started))
        self._tasks.add(task)
        task.add_done_callback(self._read_finished)
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if not started.is_set():
                task.cancel()
                await finish_source_task(task)
            raise

    async def _read_with_slot(
        self,
        source: RasterReadSource,
        request: CatalogPixelRequest | RasterPixelSourceRequest,
        started: asyncio.Event,
    ) -> RasterPixel:
        """Hold the interactive claim until the native reader has closed its dataset.

        Args:
            source: Authorized original raster for this short read.
            request: Validated source and WGS 84 position.
            started: Signals when disconnect can leave the read to finish independently.

        Returns:
            Sampled cell or the reader's out-of-bounds result.

        Raises:
            RasterUpstreamError: If the scheduler cannot confirm the claim or completion.
            RasterConflictError: If the raster cannot be sampled.
        """
        try:
            async with self._slots.acquire("raster.pixel.v1", None):
                native = asyncio.create_task(
                    run_worker_read(
                        self._pixel_reader,
                        source.data,
                        request.longitude,
                        request.latitude,
                    )
                )
                started.set()
                try:
                    return await asyncio.shield(native)
                except asyncio.CancelledError:
                    await finish_source_task(native)
                    raise
        except RequestSchedulerUnavailable as error:
            raise RasterUpstreamError(
                "The job scheduler is unavailable. Try again shortly."
            ) from error
        except (OSError, ValueError, rasterio.errors.RasterioError) as error:
            raise RasterConflictError(
                "The selected raster could not be sampled"
            ) from error

    def _read_finished(self, task: asyncio.Task[RasterPixel]) -> None:
        """Collect a finished read even if its browser has already disconnected.

        Args:
            task: Completed request that no longer owns worker capacity.
        """
        self._tasks.discard(task)
        if not task.cancelled():
            task.exception()

    async def close(self) -> None:
        """Withdraw queued requests and join native readers before closing the scheduler."""
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

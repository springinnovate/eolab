"""Prepare one complete vector layer for delivery to its authorized browser."""

from pathlib import Path

from eolab_app.catalog_selection import ResolvedCatalogSelection
from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    ProcessResultWriter,
    run_bounded_process,
)
from eolab_app.vector.errors import VectorConflictError, VectorUpstreamError
from eolab_app.vector.geopackage import LayerTooLarge, copy_vector_layer
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots

MAX_VECTOR_DOWNLOAD_BYTES = 1_000_000_000


def _write_download(
    result: ProcessResultWriter,
    source: ResolvedCatalogSelection,
    path: Path,
    limit: int,
) -> None:
    """Write the requested layer in a native worker without returning private paths.

    Args:
        result: Completion channel reporting success, overflow or a failed copy.
        source: Original authorized layer held open by the caller.
        path: Unused path in the request's temporary directory.
        limit: Maximum size in bytes including the final spatial index.
    """
    try:
        with copy_vector_layer(source, path, limit):
            pass
    except LayerTooLarge:
        result.put("oversize")
    except (RuntimeError, OSError, ValueError, MemoryError) as error:
        # SQLite reports a page-count limit as SQLITE_FULL.
        result.put("oversize" if "disk is full" in str(error).lower() else "failed")
    else:
        result.put("complete")


async def prepare_vector_download(
    source: ResolvedCatalogSelection, path: Path, slots: RequestSlots | None
) -> None:
    """Write a single-layer GeoPackage while holding shared native worker capacity.

    Args:
        source: Authorized original file, kept available until this call exits.
        path: Private destination owned and removed by the request.
        slots: Existing interactive worker scheduler.

    Raises:
        LayerTooLarge: The finished GeoPackage exceeds the download limit.
        VectorUpstreamError: No scheduler is available.
        VectorConflictError: The original layer could not be copied in time.
        asyncio.CancelledError: After the worker has stopped using both files.
    """
    try:
        if slots is None:
            raise RequestSchedulerUnavailable
        async with slots.acquire("vector.download.v1", None):
            outcome = await run_bounded_process(
                _write_download, (source, path, MAX_VECTOR_DOWNLOAD_BYTES), 120
            )
    except RequestSchedulerUnavailable as error:
        raise VectorUpstreamError("Vector downloads are unavailable.") from error
    except ProcessDeadlineError as error:
        raise VectorConflictError("The vector download timed out.") from error
    if outcome == "oversize":
        raise LayerTooLarge
    if outcome != "complete":
        raise VectorConflictError("Couldn’t create a GeoPackage for this layer.")

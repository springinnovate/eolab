"""Translate selected native records into compact GeoServer feature-ID intervals."""

import asyncio
from collections.abc import Iterable
from pathlib import Path
import struct
from threading import Event

from eolab_app.catalog_selection import ResolvedCatalogSelection, SelectionUnavailableError
from eolab_app.source_files import finish_source_task
from eolab_app.vector.errors import VectorUpstreamError
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots

_INDEX_HEADER = struct.Struct(">Bqi")
_INDEX_RECORD = struct.Struct(">qi")


async def display_feature_ranges(
    layer: ResolvedCatalogSelection, native: frozenset[int], slots: RequestSlots
) -> str:
    """Encode the selected native IDs as ordered, inclusive GeoServer intervals.

    Args:
        layer: Authorized original vector dataset.
        native: Matching record IDs from the completed spatial comparison.
        slots: Shared worker capacity for reading a Shapefile's optional GeoTools
            index. Empty selections and sources without an index need no worker.

    Returns:
        Display intervals for the WMS filter and SLD. GeoPackages keep their
        primary keys. Shapefiles use persistent indexed IDs or one-based record numbers.

    Raises:
        SelectionUnavailableError: If the index is unreadable, is outside the
            source directory or omits a selected record.
        VectorUpstreamError: If the scheduler cannot confirm the read.
        asyncio.CancelledError: After any active index reader closes its file.
    """
    if not native:
        return ""
    if layer.driver != "ESRI Shapefile":
        return await asyncio.to_thread(_format_ranges, native)
    return await shapefile_display_ranges(layer.path, native, slots)


async def shapefile_display_ranges(path: Path, native: frozenset[int], slots: RequestSlots) -> str:
    """Translate selected Shapefile records for a map filter or inspected feature.

    Args:
        path: Authorized original Shapefile.
        native: Zero-based record numbers to display.
        slots: Shared capacity for reading the optional GeoTools index.

    Returns:
        Inclusive ranges of persistent IDs, or one-based IDs without an index.

    Raises:
        SelectionUnavailableError: The index cannot identify every selected record.
        VectorUpstreamError: No worker could be scheduled.
        asyncio.CancelledError: The caller cancelled the read.
    """
    sidecar = path.with_suffix(".fix")
    if not await asyncio.to_thread(sidecar.exists):
        return await asyncio.to_thread(_format_ranges, (record + 1 for record in native))

    try:
        async with slots.acquire("vector.map-feature-ids.v1", None):
            stop = Event()
            task = asyncio.create_task(asyncio.to_thread(_indexed_ranges, sidecar, native, stop))
            try:
                return await asyncio.shield(task)
            finally:
                stop.set()
                await finish_source_task(task)
    except RequestSchedulerUnavailable as error:
        raise VectorUpstreamError("The job scheduler is unavailable. Try again shortly.") from error


def original_feature_ids(layer: ResolvedCatalogSelection, display: tuple[int, ...]) -> tuple[int, ...]:
    """Resolve map-pick identifiers to the original records before reading their attributes.

    Args:
        layer: Original file held under the caller's source authorization.
        display: Unique map feature numbers, in inspection order.

    Returns:
        Native feature IDs in the same order. GeoPackages preserve their primary keys.
        Shapefiles have one-based IDs or IDs assigned by the adjacent GeoTools index.

    Raises:
        SelectionUnavailableError: If the index escapes the source directory, is invalid,
            or the requested ID has no unique current record.
    """
    if layer.driver != "ESRI Shapefile":
        return display
    sidecar = layer.path.with_suffix(".fix")
    if not sidecar.exists():
        return tuple(fid - 1 for fid in display)
    wanted = set(display)
    current: dict[int, int] = {}
    for fid, record in _index_records(sidecar, None):
        if fid in wanted:
            current[record] = fid
        else:
            current.pop(record, None)
    inverse = {fid: record for record, fid in current.items()}
    if len(inverse) != len(current) or inverse.keys() != wanted:
        raise SelectionUnavailableError("A picked feature could not be identified in the original layer.")
    return tuple(inverse[fid] for fid in display)


def _index_records(sidecar: Path, stop: Event | None) -> Iterable[tuple[int, int]]:
    """Read GeoTools index entries in order while honoring source confinement.

    Args:
        sidecar: GeoTools index adjacent to the original Shapefile.
        stop: Optional cancellation signal for an in-process reader.

    Yields:
        Persistent display ID and zero-based original record number.

    Raises:
        SelectionUnavailableError: If the index escapes its folder, is invalid or unreadable.
        asyncio.CancelledError: When the caller stops the read.
    """
    if sidecar.resolve().parent != sidecar.parent.resolve():
        raise SelectionUnavailableError("The Shapefile feature index is outside its source directory.")
    try:
        with sidecar.open("rb") as index:
            version, remaining, _ = _INDEX_HEADER.unpack(index.read(_INDEX_HEADER.size))
            if version != 1:
                raise ValueError("Unknown feature index version")
            while remaining > 0:
                if stop is not None and stop.is_set():
                    raise asyncio.CancelledError
                count = min(remaining, 4096)
                records = index.read(count * _INDEX_RECORD.size)
                if len(records) != count * _INDEX_RECORD.size:
                    raise ValueError("Incomplete feature index")
                yield from _INDEX_RECORD.iter_unpack(records)
                remaining -= count
    except (OSError, ValueError, struct.error) as error:
        raise SelectionUnavailableError("The Shapefile feature index could not be read.") from error


def _indexed_ranges(sidecar: Path, native: frozenset[int], stop: Event) -> str:
    """Read the last persistent ID for each selected record and encode its map intervals.

    Args:
        sidecar: Optional GeoTools index next to the authorized Shapefile.
        native: Selected zero-based record numbers, which can be sparse or reordered.
        stop: Set when the requesting browser or scheduler cancels the read.

    Returns:
        The selected persistent IDs as ordered, inclusive intervals.

    Raises:
        SelectionUnavailableError: If the index escapes its source directory,
            is malformed or does not contain a selected record.
        asyncio.CancelledError: When cancellation interrupts the index scan.
    """
    if stop.is_set():
        raise asyncio.CancelledError
    selected = {record: fid for fid, record in _index_records(sidecar, stop) if record in native}
    if len(selected) != len(native):
        raise SelectionUnavailableError("A selected Shapefile record has no display ID.")
    return _format_ranges(set(selected.values()))


def _format_ranges(ids: Iterable[int]) -> str:
    """Encode unique display IDs into the map filter's inclusive interval syntax.

    Args:
        ids: Distinct display IDs in any order.

    Returns:
        Comma-separated single IDs and contiguous ranges, such as `1:3,6`.
    """
    ranges = []
    first = last = None
    for value in sorted(ids):
        if last is None or value != last + 1:
            if first is not None:
                ranges.append(str(first) if first == last else f"{first}:{last}")
            first = value
        last = value
    if first is not None:
        ranges.append(str(first) if first == last else f"{first}:{last}")
    return ",".join(ranges)

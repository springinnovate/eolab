"""Inspect Habitat input availability using authorized original polygon sources."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import cast

from rasterio.crs import CRS
from shapely.geometry import shape
from shapely.ops import unary_union

from eolab_app.catalog_selection import (
    CatalogSelection,
    CatalogSelectionReader,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
)
from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    ProcessResultWriter,
    run_bounded_process,
)
from eolab_app.processing.habitat_calculation import read_habitat_polygons
from eolab_app.processing.habitat_earth_engine import (
    HabitatCacheCoverage,
    HabitatInterpolation,
    HabitatCacheInventoryEntry,
    inspect_habitat_cache_inventory,
    get_prepared_habitat_tiles,
    inspect_habitat_cache,
    load_habitat_stack,
)
from eolab_app.processing.models import ProcessingError
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots


@asynccontextmanager
async def _acquire_cache_read_slot(
    slots: RequestSlots, operation: str
) -> AsyncIterator[None]:
    """Wait for one shared interactive worker to inspect the Habitat cache.

    Args:
        slots: Application's shared worker capacity.
        operation: Installed coverage or inventory read name.

    Yields:
        Permission to run the native read through subprocess exit.

    Raises:
        ProcessingError: If the scheduler cannot confirm the claim or native exit.
    """
    try:
        async with slots.acquire(operation, None):
            yield
    except RequestSchedulerUnavailable as error:
        raise ProcessingError(
            "scheduler_unavailable",
            "The job scheduler is unavailable. Try again shortly.",
            503,
        ) from error


def habitat_cache_coverage_process(
    writer: ProcessResultWriter,
    selection: ResolvedCatalogSelection,
    year: int,
    cache_directory: Path,
    interpolation: HabitatInterpolation | None = None,
    band_ids: tuple[str, ...] | None = None,
) -> None:
    """Read selected polygons and count cached inputs in a supervised child.

    Args:
        writer: Parent-owned result pipe receiving coverage or a safe failure.
        selection: Authorized original Catalog source and exact feature filter.
        year: Requested assessment year, checked by the scientific stack loader.
        band_ids: Selected scientific IDs, empty for all model bands, or None for exact admin stack coverage.
        interpolation: Per-source interpolation choices identifying the requested tiles.
        cache_directory: Server-controlled persistent Habitat cache root.
    """
    try:
        configuration = load_habitat_stack(year, interpolation)
        polygons = read_habitat_polygons(
            selection, CRS.from_string(configuration.grid.crs)
        )
        area = unary_union([shape(polygon) for polygon in polygons])
        if band_ids is None:
            coverage = inspect_habitat_cache(area, configuration, cache_directory)
        else:
            names = {
                band.identifier: name
                for name, band in zip(configuration.band_names(), configuration.bands)
                if band.role in ("predictor", "response")
            }
            if any(identifier not in names for identifier in band_ids):
                raise ValueError(
                    "Choose configured Habitat predictor or response bands."
                )
            selected = (
                tuple(dict.fromkeys(names[key] for key in band_ids))
                if band_ids
                else tuple(names.values())
            )
            tiles = get_prepared_habitat_tiles(
                area, configuration, cache_directory, selected
            )
            coverage = HabitatCacheCoverage(
                configuration.raster_configuration_sha256,
                year,
                tiles.required_tiles,
                len(tiles.tiles),
                tiles.missing_tiles,
            )
        writer.put(("ok", coverage))
    except SelectionUnavailableError as error:
        writer.put(("error", ("selection_unavailable", error.detail, 409)))
    except ValueError as error:
        detail = str(error)
        for path, label in (
            (selection.path, "selected polygon source"),
            (cache_directory, "Ecosystem Condition input cache"),
        ):
            detail = detail.replace(str(path), label).replace(path.as_posix(), label)
        writer.put(("error", ("invalid_habitat_area", detail, 422)))
    except OSError:
        writer.put(
            (
                "error",
                (
                    "habitat_cache_unavailable",
                    "The selected area or Ecosystem Condition input cache could not be read. Try again later.",
                    409,
                ),
            )
        )
    except Exception:
        writer.put(
            (
                "error",
                (
                    "habitat_cache_inspection_failed",
                    "Cached Ecosystem Condition inputs could not be checked. Try again later.",
                    500,
                ),
            )
        )


async def get_habitat_cache_coverage(
    selection: CatalogSelection,
    year: int,
    selections: CatalogSelectionReader,
    cache_directory: Path,
    *,
    request_slots: RequestSlots,
    interpolation: HabitatInterpolation | None = None,
    band_ids: tuple[str, ...] | None = None,
) -> HabitatCacheCoverage:
    """Return current cached input counts for a Catalog polygon selection.

    Resolves the original source through Catalog authorization, then reads exact
    polygons in a child process. Cancellation stops and joins that process before
    returning. No geometry is retained, no pixels are read and no downloads start.

    Args:
        selection: Path-free Catalog source and immutable feature filter.
        year: Requested scientific assessment year.
        band_ids: Selected scientific IDs, empty for all model bands, or None for exact admin stack coverage.
        interpolation: Per-source interpolation choices identifying the requested tiles.
        selections: Existing Catalog source authorization boundary.
        cache_directory: Server-controlled persistent Habitat cache root.
        request_slots: Shared worker capacity for the requested native inspection.

    Returns:
        Advisory required, cached and missing tile counts for the selected area.

    Raises:
        SelectionUnavailableError: If Catalog identity or source access fails.
        ProcessingError: If polygons, the year, native execution or cache reads fail.
        asyncio.CancelledError: After the native child stops on cancellation.
    """
    # Resolving a spatial predicate may itself need the only worker.
    resolved = await selections.resolve_for_sampling(selection)
    async with _acquire_cache_read_slot(request_slots, "habitat.cache-coverage.v1"):
        return await read_resolved_habitat_cache_coverage(
            resolved, year, cache_directory, interpolation, band_ids
        )


async def read_resolved_habitat_cache_coverage(
    resolved: ResolvedCatalogSelection,
    year: int,
    cache_directory: Path,
    interpolation: HabitatInterpolation | None = None,
    band_ids: tuple[str, ...] | None = None,
) -> HabitatCacheCoverage:
    """Count cached tiles in an authorized polygon selection using the caller's worker.

    Args:
        resolved: Original source and fully evaluated selection predicate.
        year: Assessment year for the scientific stack.
        band_ids: Selected scientific IDs, empty for all model bands, or None for exact admin stack coverage.
        interpolation: Per-source interpolation choices identifying the requested tiles.
        cache_directory: Server-controlled Habitat input cache.

    Returns:
        Required, cached and missing tile counts.

    Raises:
        ProcessingError: If the native source or cache read fails.
        asyncio.CancelledError: After the native reader exits.
    """
    try:
        status, result = await run_bounded_process(
            habitat_cache_coverage_process,
            (resolved, year, cache_directory, interpolation, band_ids),
            None,
        )
    except ProcessDeadlineError as error:
        raise ProcessingError(
            "habitat_cache_inspection_failed",
            "Cached Ecosystem Condition inputs could not be checked. Try again later.",
            500,
        ) from error
    if status != "ok":
        raise ProcessingError(*result)
    return cast(HabitatCacheCoverage, result)


def habitat_cache_inventory_process(
    writer: ProcessResultWriter, cache_directory: Path
) -> None:
    """Read the current cache inventory in a supervised child without source access.

    Args:
        writer: Parent-owned result pipe receiving rows or a path-free failure.
        cache_directory: Server-controlled persistent Habitat cache root.
    """
    try:
        writer.put(("ok", inspect_habitat_cache_inventory(cache_directory)))
    except (OSError, ValueError):
        writer.put(
            (
                "error",
                (
                    "habitat_cache_unavailable",
                    "The Ecosystem Condition cache inventory could not be read. Try again later.",
                    409,
                ),
            )
        )
    except Exception:
        writer.put(
            (
                "error",
                (
                    "habitat_cache_inventory_failed",
                    "The Ecosystem Condition cache inventory could not be read. Try again later.",
                    500,
                ),
            )
        )


async def get_habitat_cache_inventory(
    cache_directory: Path,
    request_slots: RequestSlots,
) -> tuple[HabitatCacheInventoryEntry, ...]:
    """Return cache-wide tile counts after supervised filesystem enumeration.

    No Catalog source, geometry, credentials or preparation history is needed.
    Cancellation stops and joins the native reader before returning.

    Args:
        cache_directory: Server-controlled persistent Habitat cache root.
        request_slots: Shared request capacity held until the native reader exits.

    Returns:
        Separate configuration rows with completed tiles and stored tile bytes.

    Raises:
        ProcessingError: If metadata, filesystem reads or native execution fail.
        asyncio.CancelledError: After the native child stops on cancellation.
    """
    try:
        async with _acquire_cache_read_slot(request_slots, "habitat.cache-inventory.v1"):
            status, result = await run_bounded_process(
                habitat_cache_inventory_process, (cache_directory,), None
            )
    except ProcessDeadlineError as error:
        raise ProcessingError(
            "habitat_cache_inventory_failed",
            "The Ecosystem Condition cache inventory could not be read. Try again later.",
            500,
        ) from error
    if status != "ok":
        raise ProcessingError(*result)
    return cast(tuple[HabitatCacheInventoryEntry, ...], result)

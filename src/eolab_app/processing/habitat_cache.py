"""Inspect Habitat input availability using authorized original polygon sources."""

import asyncio
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field, replace
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Event
from typing import cast
from weakref import WeakValueDictionary

from nhi_terrestrial_integrity_modeling.analysis_config import (
    RasterCacheGrid,
    RasterStackConfiguration,
)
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
from eolab_app.processing.habitat_calculation import (
    habitat_plan_selection_key,
    read_habitat_polygons,
)
from eolab_app.processing.habitat_earth_engine import (
    HabitatCacheCoverage,
    HabitatInterpolation,
    HabitatCacheInventoryEntry,
    inspect_habitat_cache_inventory,
    HabitatTilePlan,
    locate_prepared_habitat_tiles,
    plan_habitat_tiles,
    inspect_habitat_cache,
    load_habitat_stack,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.source_files import finish_source_task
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


def plan_habitat_selection_process(
    writer: ProcessResultWriter,
    selection: ResolvedCatalogSelection,
    grid: RasterCacheGrid,
) -> None:
    """Read authorized polygons and send their ordered acquisition tiles to the parent.

    Args:
        writer: Supervised result pipe receiving the plan or a path-free error.
        selection: Original source and exact filter already resolved by the Catalog.
        grid: Scientific grid defining tile boundaries and projection.
    """
    try:
        polygons = read_habitat_polygons(selection, CRS.from_string(grid.crs))
        area = unary_union([shape(polygon) for polygon in polygons])
        writer.put(("ok", plan_habitat_tiles(area, grid)))
    except SelectionUnavailableError as error:
        writer.put(("error", ("selection_unavailable", error.detail, 409)))
    except ValueError as error:
        writer.put(
            (
                "error",
                (
                    "invalid_habitat_area",
                    str(error).replace(str(selection.path), "selected polygon source"),
                    422,
                ),
            )
        )
    except OSError:
        writer.put(
            (
                "error",
                (
                    "habitat_cache_unavailable",
                    "The selected area could not be read.",
                    409,
                ),
            )
        )


@dataclass
class HabitatTilePlans:
    """Keep ordered tile coordinates for authorized preparation selections in one app instance.

    Each entry contains grid positions only. The caller resolves Catalog membership
    and the source before every lookup. Availability is read again for every coverage request.
    """

    _plans: dict[tuple[str, Path, RasterCacheGrid], HabitatTilePlan] = field(
        default_factory=dict, init=False
    )
    _pending: WeakValueDictionary[tuple[str, Path, RasterCacheGrid], asyncio.Lock] = (
        field(default_factory=WeakValueDictionary, init=False)
    )

    async def get_tile_plan(
        self,
        resolved: ResolvedCatalogSelection,
        grid: RasterCacheGrid,
        slots: RequestSlots,
    ) -> HabitatTilePlan:
        """Return the ordered tiles, sharing simultaneous cold reads of the same authorized area.

        Args:
            resolved: Original source, exact typed filter and any evaluated feature matches.
            grid: Installed acquisition grid, independent of year or chosen variables.
            slots: Shared capacity acquired only when the polygons must be read.

        Returns:
            Exact positive-area tile coordinates in scientific traversal order.

        Raises:
            ProcessingError: If the native reader fails to plan the selected area.
        """
        selection_key = habitat_plan_selection_key(resolved)
        key = selection_key, resolved.path, grid
        if key in self._plans:
            return self._plans[key]
        lock = self._pending.setdefault(key, asyncio.Lock())
        async with lock:
            if key not in self._plans:
                async with _acquire_cache_read_slot(slots, "habitat.cache-coverage.v1"):
                    try:
                        status, value = await run_bounded_process(
                            plan_habitat_selection_process, (resolved, grid), None
                        )
                    except ProcessDeadlineError as error:
                        raise ProcessingError(
                            "habitat_cache_inspection_failed",
                            "The area tiles could not be checked. Try again later.",
                            500,
                        ) from error
                    if status != "ok":
                        raise ProcessingError(*value)
                    self._plans[key] = replace(value, selection_key=selection_key)
        return self._plans[key]


def _prepared_coverage(
    plan: HabitatTilePlan,
    configuration: RasterStackConfiguration,
    cache_directory: Path,
    band_ids: tuple[str, ...],
    check_cancelled: Callable[[], None],
) -> HabitatCacheCoverage:
    """Count current tile publications for all selected variables without opening rasters.

    Args:
        plan: Authorized acquisition coordinates in grid order.
        configuration: Installed year and scientific dataset settings.
        cache_directory: Private root holding the published tile directories.
        band_ids: Required predictor/response identifiers, or empty for all variables.
        check_cancelled: Stop between file reads when the requester disconnects.

    Returns:
        Current required, cached and missing tile counts.

    Raises:
        ProcessingError: If a requested ID is outside the configured variables.
        OSError: If a publication directory cannot be inspected.
    """
    names = {
        band.identifier: name
        for name, band in zip(configuration.band_names(), configuration.bands)
        if band.role in ("predictor", "response")
    }
    if any(identifier not in names for identifier in band_ids):
        raise ProcessingError(
            "invalid_habitat_band",
            "Choose configured Habitat predictor or response bands.",
            422,
        )
    selected = (
        tuple(dict.fromkeys(names[key] for key in band_ids))
        if band_ids
        else tuple(names.values())
    )
    tiles = locate_prepared_habitat_tiles(
        plan, configuration, cache_directory, selected, check_cancelled=check_cancelled
    )
    return HabitatCacheCoverage(
        configuration.raster_configuration_sha256,
        configuration.year,
        tiles.required_tiles,
        len(tiles.tiles),
        tiles.missing_tiles,
    )


async def read_planned_habitat_coverage(
    plans: HabitatTilePlans,
    resolved: ResolvedCatalogSelection,
    year: int,
    cache_directory: Path,
    interpolation: HabitatInterpolation | None,
    band_ids: tuple[str, ...],
    slots: RequestSlots,
) -> HabitatCacheCoverage:
    """Count currently published tiles after resolving this area and its scientific grid.

    Args:
        plans: Tile coordinates retained by this application instance.
        resolved: Catalog-authorized source and evaluated feature filter.
        year: Requested scientific assessment year.
        cache_directory: Private root of the immutable tile publications.
        interpolation: Effective method overrides for the requested stack.
        band_ids: Required scientific variables, or empty for all model variables.
        slots: Shared capacity held through native planning and file lookup.

    Returns:
        Fresh required, present and missing counts, including partial coverage.

    Raises:
        ProcessingError: If the area, stack or cache cannot be inspected.
        asyncio.CancelledError: After the calculation or pending filesystem read has stopped.
    """
    try:
        configuration = load_habitat_stack(year, interpolation)
        plan = await plans.get_tile_plan(resolved, configuration.grid, slots)
        async with _acquire_cache_read_slot(slots, "habitat.cache-coverage.v1"):
            stopped = Event()

            def check_cancelled() -> None:
                """Stop the file lookup when the caller has canceled the coverage request."""
                if stopped.is_set():
                    raise asyncio.CancelledError

            read = asyncio.create_task(
                asyncio.to_thread(
                    _prepared_coverage,
                    plan,
                    configuration,
                    cache_directory,
                    band_ids,
                    check_cancelled,
                )
            )
            try:
                return await asyncio.shield(read)
            except asyncio.CancelledError:
                stopped.set()
                await finish_source_task(read)
                raise
    except ValueError as error:
        raise ProcessingError(
            "invalid_habitat_area",
            str(error).replace(str(cache_directory), "Ecosystem Condition input cache"),
            422,
        ) from error
    except OSError as error:
        raise ProcessingError(
            "habitat_cache_unavailable",
            "Cached Ecosystem Condition inputs could not be checked. Try again later.",
            409,
        ) from error


def habitat_cache_coverage_process(
    writer: ProcessResultWriter,
    selection: ResolvedCatalogSelection,
    year: int,
    cache_directory: Path,
    interpolation: HabitatInterpolation | None = None,
) -> None:
    """Read selected polygons and count cached inputs in a supervised child.

    Args:
        writer: Parent-owned result pipe receiving coverage or a safe failure.
        selection: Authorized original Catalog source and exact feature filter.
        year: Requested assessment year, checked by the scientific stack loader.
        interpolation: Per-source interpolation choices identifying the requested tiles.
        cache_directory: Server-controlled persistent Habitat cache root.
    """
    try:
        configuration = load_habitat_stack(year, interpolation)
        polygons = read_habitat_polygons(
            selection, CRS.from_string(configuration.grid.crs)
        )
        area = unary_union([shape(polygon) for polygon in polygons])
        coverage = inspect_habitat_cache(area, configuration, cache_directory)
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
) -> HabitatCacheCoverage:
    """Return current cached input counts for a Catalog polygon selection.

    Resolves the original source through Catalog authorization, then reads exact
    polygons in a child process. Cancellation stops and joins that process before
    returning. No geometry is retained, no pixels are read and no downloads start.

    Args:
        selection: Path-free Catalog source and immutable feature filter.
        year: Requested scientific assessment year.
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
            resolved, year, cache_directory, interpolation
        )


async def read_resolved_habitat_cache_coverage(
    resolved: ResolvedCatalogSelection,
    year: int,
    cache_directory: Path,
    interpolation: HabitatInterpolation | None = None,
) -> HabitatCacheCoverage:
    """Count cached tiles in an authorized polygon selection using the caller's worker.

    Args:
        resolved: Original source and fully evaluated selection predicate.
        year: Assessment year for the scientific stack.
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
            (resolved, year, cache_directory, interpolation),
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

"""Read published GeoTIFF observations and available dates from their catalog."""

import json
import sqlite3
from calendar import monthrange
from collections.abc import Iterable, Iterator
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from affine import Affine
from rasterio.crs import CRS
import yaml

from eolab_app.cube_range_cache import UNAVAILABLE, read_cache_info
from eolab_app.raster.errors import RasterAssetError, RasterConflictError
from eolab_app.raster.geographic_bounds import covers_full_longitude_turn
from eolab_app.raster.source_models import (
    ObservationLabelInterval,
    TemporalIntervalSelection,
    TemporalRasterSelection,
    TemporalTimeChoices,
    TemporalTimeQuery,
    TemporalTimeline,
    TemporalVariableSelection,
)
from eolab_app.raster.temporal import TemporalObservation


@contextmanager
def open_temporal_catalog(
    item: dict[str, Any], selection: TemporalVariableSelection, mount: Path
) -> Iterator[tuple[Path, sqlite3.Connection]]:
    """Open the selected variable's producer catalog inside its authorized mount.

    Args:
        item: Authoritative admitted temporal Catalog Item.
        selection: Validated dataset identity and variable.
        mount: Source mount enclosing the descriptor and archive.

    Yields:
        Confined archive directory and a read-only SQLite connection.

    Raises:
        RasterAssetError: If the variable is unknown or a source escapes its mount.
        RasterConflictError: If the descriptor, catalog or returned metadata cannot be read.
    """
    variables = item["properties"]["cube:variables"]
    if selection.variable not in variables:
        raise RasterAssetError("This dataset does not contain the selected variable.")
    try:
        mount = mount.resolve()
        uri = urlsplit(item["assets"]["eolab:temporal-source"]["href"])
        mount_uri = urlsplit(mount.as_uri())
        prefix = unquote(mount_uri.path).rstrip("/") + "/"
        uri_path = unquote(uri.path)
        if (
            uri.scheme != "file"
            or uri.netloc != mount_uri.netloc
            or uri.query
            or uri.fragment
            or not uri_path.startswith(prefix)
        ):
            raise RasterAssetError("The temporal dataset is outside the source mount.")
        descriptor = (mount / uri_path[len(prefix) :]).resolve()
        if not descriptor.is_relative_to(mount):
            raise RasterAssetError("The temporal dataset is outside the source mount.")
        description = yaml.safe_load(descriptor.read_text(encoding="utf-8"))
        root = descriptor.parent
        catalog = (root / description["source"]["catalog"]).resolve()
        if not catalog.is_relative_to(root):
            raise RasterAssetError("The temporal catalog is outside its archive.")
        catalog_uri = catalog.as_uri()
        if catalog.drive.startswith("\\\\"):
            catalog_uri = catalog_uri.replace("file://", "file:////", 1)
        with closing(sqlite3.connect(f"{catalog_uri}?mode=ro", uri=True)) as connection:
            yield root, connection
    except (OSError, sqlite3.Error, yaml.YAMLError, ValueError, OverflowError) as error:
        raise RasterConflictError(
            "The temporal dataset metadata could not be read."
        ) from error


def observation_datetime(seconds: int) -> datetime:
    """Return an aware UTC time for epoch seconds, including dates before 1970.

    Args:
        seconds: Admitted observation or interval time since the Unix epoch.

    Returns:
        A timezone-aware UTC datetime.
    """
    return datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=seconds)


def get_temporal_observations(
    item: dict[str, Any],
    selection: TemporalRasterSelection | TemporalIntervalSelection,
    mount: Path,
    *,
    require_regular_files: bool = False,
) -> tuple[TemporalObservation, ...]:
    """Return selected GeoTIFF paths and their declared observation intervals.

    Catalog admission establishes the grid and metadata contract. Query actual
    per-variable coverage to distinguish absent observations from present rasters
    whose cells are all NoData. The archive stays unchanged during calculation.

    Args:
        item: Authoritative Catalog Item for the requested dataset.
        selection: Validated variable and observation label or requested period.
        mount: Source mount enclosing the admitted descriptor and archive.
        require_regular_files: Reject missing or linked members of a managed copy
            so the resolver can read the entire selection from the original mount.

    Returns:
        Observations in increasing label order, sharing their immutable admitted
        grid metadata. Intervals may have gaps or be empty; an exact observation
        request returns one observation.

    Raises:
        RasterAssetError: If the variable is unknown or a source escapes its mount.
        RasterConflictError: If an observation is absent or metadata cannot be read.
    """
    variables = item["properties"]["cube:variables"]
    with open_temporal_catalog(item, selection, mount) as (root, connection):
        if isinstance(selection, TemporalRasterSelection):
            condition = "valid_time = ?"
            parameters = (selection.time.timestamp(),)
        elif (
            isinstance(selection, ObservationLabelInterval)
            or variables[selection.variable]["eolab:time_support"] == "instantaneous"
        ):
            condition = "valid_time >= ? AND valid_time < ?"
            parameters = (
                selection.start_time.timestamp(),
                selection.end_time.timestamp(),
            )
        else:
            condition = "interval_start < ? AND interval_end > ?"
            parameters = (
                selection.end_time.timestamp(),
                selection.start_time.timestamp(),
            )
        catalog = None
        if isinstance(selection, ObservationLabelInterval):
            if not read_cache_info(connection, selection.variable):
                raise RasterConflictError(UNAVAILABLE)
            catalog = Path(connection.execute("PRAGMA database_list").fetchone()[2])
        observations = read_archive_observations(
            root,
            connection,
            selection.variable,
            condition,
            parameters,
            catalog,
            item["assets"]["eolab:temporal-source"].get("eolab:publication_id"),
            require_regular_files=require_regular_files,
        )
    if isinstance(selection, TemporalRasterSelection) and not observations:
        raise RasterConflictError(
            "No observation is available for this variable at the selected time."
        )
    return observations


def read_archive_observations(
    root: Path,
    connection: sqlite3.Connection,
    variable: str,
    condition: str = "1",
    parameters: tuple[float, ...] = (),
    catalog: Path | None = None,
    catalog_publication_id: str | None = None,
    *,
    require_regular_files: bool = False,
) -> tuple[TemporalObservation, ...]:
    """Locate ordered, confined GeoTIFF observations in an opened producer archive.

    Args:
        root: Resolved directory enclosing the archive.
        connection: Producer observation index.
        variable: Logical variable to read.
        condition: Internal SQL selection on observation time.
        parameters: Bound times for that selection.
        catalog: Authorized cache index to carry into a label-based range read.
        catalog_publication_id: Private publication ID, absent for standalone archive reads.
        require_regular_files: Require the indexed files themselves in a managed copy.

    Returns:
        Native metadata in chronological order.

    Raises:
        RasterAssetError: A member path escapes the archive.
        RasterConflictError: A required local file is missing or linked.
    """
    rows = connection.execute(
        "SELECT path, valid_time, reference_time, interval_start, interval_end, "
        "transform, crs, nodata, width FROM observations "
        f"WHERE variable = ? AND {condition} ORDER BY valid_time",
        (variable, *parameters),
    )
    observations: list[TemporalObservation] = []
    for path, time, reference, start, end, grid, projection, nodata, width in rows:
        member = Path(path)
        raster_path = (root / member).resolve()
        if member.is_absolute() or not raster_path.is_relative_to(root):
            raise RasterAssetError("The selected raster is outside its archive.")
        if require_regular_files and (
            raster_path != root / member or not raster_path.is_file()
        ):
            raise RasterConflictError("The local observation is unavailable.")
        if not observations:
            transform = Affine.from_gdal(*json.loads(grid))
            crs = CRS.from_user_input(projection)
            cyclic_x = covers_full_longitude_turn(crs, width * transform.a)
        observations.append(
            TemporalObservation(
                path=raster_path,
                time=observation_datetime(time),
                reference_time=(
                    None if reference is None else observation_datetime(reference)
                ),
                interval_start=observation_datetime(start),
                interval_end=observation_datetime(end),
                transform=transform,
                crs=crs,
                nodata=None if nodata is None else float(nodata),
                cyclic_x=cyclic_x,
                range_catalog=catalog,
                catalog_publication_id=catalog_publication_id,
            )
        )
    return tuple(observations)


def _time_runs(seconds: Iterable[int]) -> Iterator[tuple[int, int, int]]:
    """Group consecutive timestamps with equal spacing, preserving every gap.

    Args:
        seconds: Unix seconds in observation order.

    Yields:
        First Unix second, spacing in seconds and number of entries in each run.
    """
    first = spacing = count = 0
    for instant in seconds:
        if count == 0:
            first = instant
        elif count == 1:
            spacing = instant - first
        elif instant != first + spacing * count:
            yield first, spacing, count
            first, spacing, count = instant, 0, 0
        count += 1
    if count:
        yield first, spacing, count


def get_temporal_time_choices(
    item: dict[str, Any], query: TemporalTimeQuery, mount: Path
) -> TemporalTimeChoices:
    """List available months and observation labels without opening rasters.

    Seek from each month's first published observation to the start of the next
    UTC month using the producer's variable/time index. Observation labels can
    have gaps and are distinct from physical support intervals.

    Args:
        item: Authoritative temporal Catalog Item.
        query: Variable and optional requested UTC month.
        mount: Configured source mount enclosing the archive.

    Returns:
        Available months and ordered labels for the requested or latest month.
        An explicit unavailable month returns no times without changing month.

    Raises:
        RasterAssetError: If the variable is unknown or a source escapes its mount.
        RasterConflictError: If metadata cannot be read or the variable has no observations.
    """
    period = item["properties"].get("eolab:time_labels")
    # Keys for prepared intervals are their exclusive ends, at whole-second precision.
    shift = int(
        period in {"calendar_year", "calendar_month", "calendar_day", "explicit"}
    )
    with open_temporal_catalog(item, query, mount) as (_, connection):
        months = tuple(
            month
            for (month,) in connection.execute(
                """
                WITH RECURSIVE populated_months(first_valid_time) AS (
                    SELECT MIN(valid_time) FROM observations WHERE variable = :variable
                    UNION ALL
                    SELECT (
                        SELECT valid_time FROM observations
                        WHERE variable = :variable AND valid_time >= CAST(strftime(
                            '%s', populated_months.first_valid_time - :shift, 'unixepoch',
                            'start of month', '+1 month'
                        ) AS INTEGER) + :shift
                        ORDER BY valid_time LIMIT 1
                    )
                    FROM populated_months WHERE first_valid_time IS NOT NULL
                )
                SELECT strftime('%Y-%m', first_valid_time - :shift, 'unixepoch')
                FROM populated_months WHERE first_valid_time IS NOT NULL
                ORDER BY first_valid_time
                """,
                {"variable": query.variable, "shift": shift},
            )
        )
        if not months:
            raise RasterConflictError(
                "No observations are available for this variable."
            )
        selected_month = query.month if query.month is not None else months[-1]
        year, month = map(int, selected_month.split("-"))
        start_seconds = (
            datetime(year, month, 1, tzinfo=timezone.utc).timestamp() + shift
        )
        # The exclusive end of December 9999 is representable in Unix seconds.
        end_seconds = start_seconds + monthrange(year, month)[1] * 86_400
        start_column = "interval_start" if period == "explicit" else "NULL"
        times = []
        interval_starts = {} if period == "explicit" else None
        for time, start in connection.execute(
            f"SELECT valid_time, {start_column} FROM observations WHERE variable = ? "
            "AND valid_time >= ? AND valid_time < ? ORDER BY valid_time",
            (query.variable, start_seconds, end_seconds),
        ):
            label = (
                observation_datetime(time)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z")
            )
            times.append(label)
            if interval_starts is not None:
                interval_starts[label] = (
                    observation_datetime(start)
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z")
                )
        timeline = None
        if query.include_timeline:
            ordered = " FROM observations WHERE variable = ? ORDER BY valid_time"
            keys = connection.execute("SELECT valid_time" + ordered, (query.variable,))
            starts = None
            if period == "explicit":
                rows = connection.execute(
                    "SELECT interval_start" + ordered, (query.variable,)
                )
                starts = tuple(_time_runs(start for (start,) in rows))
            timeline = TemporalTimeline(
                tuple(_time_runs(time for (time,) in keys)),
                starts,
                read_cache_info(connection, query.variable),
            )
    return TemporalTimeChoices(
        months, selected_month, tuple(times), interval_starts, timeline
    )

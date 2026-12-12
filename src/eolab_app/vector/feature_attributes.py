"""Read identified feature attributes for inspection without loading map geometry."""

import math
import sqlite3
from contextlib import closing
from time import monotonic
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.bounded_vector import (
    MAX_SCANNED_FEATURES,
    VectorReadLimits,
    _limit_memory,
)
from eolab_app.catalog_selection import (
    FeatureId,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
    VectorSelection,
)
from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    ProcessResultWriter,
    run_bounded_process,
)
from eolab_app.feature_intersection import iter_original_features
from eolab_app.vector.errors import VectorConflictError, VectorUpstreamError
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots

MAX_FEATURE_ATTRIBUTE_BYTES = 8 * 1024**2
"""Maximum encoded inspection response, independent of map geometry budgets."""


class ExactIntegerAttribute(BaseModel):
    """Carry an integer outside JavaScript's safe range as signed decimal text."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    integer: str


FeatureAttributeValue = str | int | float | bool | None | ExactIntegerAttribute
"""Scalar feature reading, with exact decimal encoding for wide integers."""


class FeatureAttributesRequest(BaseModel):
    """Read an exact ordered set of native IDs from a path-free filtered source.

    IDs use canonical signed-64-bit decimal strings so browser JSON cannot round
    them. The literal "allMatching" enumerates the original filtered layer. An empty
    list always returns zero features. Interactive budgets apply to both modes.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    selection: VectorSelection
    featureIds: Annotated[tuple[FeatureId, ...], Field(max_length=MAX_SCANNED_FEATURES)] | Literal["allMatching"]
    idSource: Literal["native", "map"] = "native"

    @field_validator("featureIds")
    @classmethod
    def require_unique_ids(cls, feature_ids: tuple[str, ...] | Literal["allMatching"]) -> tuple[str, ...] | Literal["allMatching"]:
        """Require unique canonical native IDs at the external request boundary.

        Args:
            feature_ids: Submitted native-ID text in requested order.

        Returns:
            The unchanged unique IDs.

        Raises:
            ValueError: If an ID is noncanonical, outside signed-64-bit range,
                or occurs more than once.
        """
        if feature_ids == "allMatching":
            return feature_ids
        if len(set(feature_ids)) != len(feature_ids):
            raise ValueError("Select each feature ID only once")
        return feature_ids


class FeatureAttributes(BaseModel):
    """Native ID as decimal text and scalar attributes, without display geometry.

    Integers outside ±(2**53 - 1) use {"integer": "<decimal digits>"} so a
    browser can distinguish them from numeric-looking text. Non-finite numbers
    become null. Binary and other nonscalar values are
    omitted, matching the scalar observations consumed by feature plots.
    When available, bbox covers the full original line or polygon in WGS84,
    rounded outward by the GeoPackage RTree. It contains no vertices.
    """

    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)
    id: str
    properties: dict[str, FeatureAttributeValue]
    bbox: tuple[float, float, float, float] | None = Field(default=None, exclude_if=lambda bounds: bounds is None)


class FeatureAttributesResult(BaseModel):
    """Complete ordered attributes tied to their original source and predicate.

    An empty request has an empty features tuple. Missing or filtered-out IDs
    fail the complete read; they are never silently dropped from a plotted set.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    selection: VectorSelection
    features: tuple[FeatureAttributes, ...]


async def read_feature_attributes(
    target: ResolvedCatalogSelection,
    feature_ids: tuple[int, ...] | None,
    slots: RequestSlots | None,
    *, map_ids: bool = False,
) -> FeatureAttributesResult:
    """Read selected attributes in a shared worker slot while the source is held.

    Args:
        target: Authorized original source with its exact filter already bound.
        feature_ids: Requested native IDs in order, or None for all matching features.
        map_ids: Translate IDs supplied by a map click using the authorized original dataset.
        slots: Shared request scheduler, or None for selection-only consumers.
            Empty reads need no slot.

    Returns:
        Every requested row and the unchanged public source descriptor, including
        empty success. No geometry, WMS publication, or display outline is needed.

    Raises:
        VectorConflictError: If a requested ID is unavailable, excluded by the
            filter, or the complete read exceeds time, memory, feature, or
            eight-MiB encoded-response budgets.
        VectorUpstreamError: If the scheduler is unavailable or its lease is lost.
        asyncio.CancelledError: After the native process stops reading the source.
    """
    if feature_ids == ():
        return FeatureAttributesResult(selection=target.selection, features=())
    limits = VectorReadLimits()
    try:
        if slots is None:
            raise RequestSchedulerUnavailable
        async with slots.acquire("vector.feature-attributes.v1", None):
            result, error = await run_bounded_process(
                _read_feature_attributes, (target, feature_ids, limits, map_ids), limits.seconds
            )
    except RequestSchedulerUnavailable as error:
        raise VectorUpstreamError(
            "The job scheduler is unavailable. Try again shortly."
        ) from error
    except ProcessDeadlineError as error:
        raise VectorConflictError(
            "Reading these feature attributes took too long. "
            "Select fewer features and try again."
        ) from error
    if error is not None:
        raise VectorConflictError(error)
    return result


def _read_feature_attributes(
    writer: ProcessResultWriter,
    target: ResolvedCatalogSelection,
    feature_ids: tuple[int, ...] | None,
    limits: VectorReadLimits,
    map_ids: bool = False,
) -> None:
    """Return complete scalar rows or a safe failure from a supervised native read.

    Args:
        writer: Parent waiting for the result and optional failure message.
        target: Authorized immutable source and prepared exact predicate.
        feature_ids: Ordered original IDs, or None to enumerate the captured filter.
        map_ids: Whether the IDs came from a published map click.
        limits: Interactive time, feature-work, and memory budgets. Geometry
            limits do not apply because native geometry is not decoded.
    """
    try:
        if map_ids and feature_ids:
            from eolab_app.vector.display_feature_ids import original_feature_ids

            feature_ids = original_feature_ids(target, feature_ids)
        result = collect_feature_attributes(target, feature_ids, limits)
    except (GeometryValidationError, SelectionUnavailableError) as error:
        writer.put((None, str(error)))
        return
    writer.put((result, None))


def _attach_indexed_feature_bounds(
    target: ResolvedCatalogSelection,
    rows: list[FeatureAttributes],
    remaining_bytes: int,
    deadline: float,
) -> None:
    """Add indexed WGS84 bounds to matched lines and polygons for immediate map zoom.

    Only indexed WGS84 GeoPackage layers qualify. Missing bounds or exhausted
    budgets leave zoom to the original-source extent reader. No feature
    geometry is loaded and additional IDs are never returned.

    Args:
        target: Authorized original dataset held open for this attribute read.
        rows: Ordered, already matched native IDs and attributes to enrich in place.
        remaining_bytes: Spare response space after accounting for all required attributes.
        deadline: End of the supervised read. Optional bounds may be omitted.
    """
    if not rows or target.driver != "GPKG":
        return
    try:
        with closing(sqlite3.connect(target.path.resolve().as_uri() + "?mode=ro", uri=True)) as database:
            index = database.execute(
                """SELECT schema.name FROM gpkg_geometry_columns AS geometry
                   JOIN gpkg_spatial_ref_sys AS crs USING (srs_id)
                   JOIN sqlite_schema AS schema ON schema.type = 'table'
                     AND schema.name = 'rtree_' || geometry.table_name || '_' || geometry.column_name
                   WHERE geometry.table_name = ?
                     AND upper(geometry.geometry_type_name) IN
                         ('LINESTRING', 'MULTILINESTRING', 'POLYGON', 'MULTIPOLYGON')
                     AND upper(crs.organization) = 'EPSG' AND crs.organization_coordsys_id = 4326""",
                (target.selection.layerName,),
            ).fetchone()
            if index is None:
                return
            table = '"' + index[0].replace('"', '""') + '"'
            for start in range(0, len(rows), 256):
                if monotonic() >= deadline:
                    return
                batch = rows[start:start + 256]
                positions = {int(row.id): start + offset for offset, row in enumerate(batch)}
                placeholders = ",".join("?" for _ in batch)
                for fid, west, south, east, north in database.execute(
                    f"SELECT id,minx,miny,maxx,maxy FROM {table} WHERE id IN ({placeholders})",
                    tuple(positions),
                ):
                    if not (-180 <= west <= east <= 180 and -90 <= south <= north <= 90):
                        continue
                    position = positions[fid]
                    original = rows[position]
                    enriched = original.model_copy(update={"bbox": (west, south, east, north)})
                    added = len(enriched.model_dump_json()) - len(original.model_dump_json())
                    if added > remaining_bytes:
                        return
                    remaining_bytes -= added
                    rows[position] = enriched
    except sqlite3.Error:
        # Optional source metadata must never prevent a completed attribute read.
        return


def collect_feature_attributes(
    target: ResolvedCatalogSelection,
    feature_ids: tuple[int, ...] | None,
    limits: VectorReadLimits,
) -> FeatureAttributesResult:
    """Read complete, ordered scalar rows inside an already supervised worker.

    Args:
        target: Authorized original file with its exact predicate bound.
        feature_ids: Ordered native IDs, or None for every matching original feature.
        limits: Interactive feature, memory and time budgets.

    Returns:
        Every requested row with its original source descriptor.

    Raises:
        GeometryValidationError: The read exceeds a work, memory or response budget.
        SelectionUnavailableError: The source or a selected feature is unavailable.
    """
    if feature_ids == ():
        return FeatureAttributesResult(selection=target.selection, features=())
    try:
        with _limit_memory(limits.memory_bytes):
            requested_ids = (
                tuple(sorted(target.matches.ids))
                if feature_ids is None and target.matches is not None
                else feature_ids
            )
            features: list[FeatureAttributes] = []
            envelope = FeatureAttributesResult(selection=target.selection, features=())
            encoded_size = len(envelope.model_dump_json(by_alias=True).encode("utf-8"))
            deadline = monotonic() + limits.seconds
            with closing(
                iter_original_features(
                    target,
                    limits,
                    deadline,
                    feature_ids=requested_ids,
                    read_geometry=False,
                )
            ) as originals:
                for feature_id, properties, _geometry in originals:
                    scalars: dict[str, FeatureAttributeValue] = {}
                    for name, value in properties.items():
                        if isinstance(value, int) and abs(value) >= 2**53:
                            scalars[name] = ExactIntegerAttribute(integer=str(value))
                        elif value is None or isinstance(value, (str, int, bool)):
                            scalars[name] = value
                        elif isinstance(value, float):
                            scalars[name] = value if math.isfinite(value) else None
                    feature = FeatureAttributes(id=str(feature_id), properties=scalars)
                    encoded_size += len(
                        feature.model_dump_json().encode("utf-8")
                    ) + bool(features)
                    if encoded_size > MAX_FEATURE_ATTRIBUTE_BYTES:
                        raise GeometryValidationError(
                            "These features contain too much attribute data to inspect at once. "
                            "Select fewer features and try again."
                        )
                    features.append(feature)
            if requested_ids is not None and len(features) != len(requested_ids):
                raise SelectionUnavailableError(
                    "Some selected features do not match this layer's filter. Select the features again."
                )
            _attach_indexed_feature_bounds(
                target, features, MAX_FEATURE_ATTRIBUTE_BYTES - encoded_size, deadline
            )
            return FeatureAttributesResult(
                selection=target.selection, features=tuple(features)
            )
    except MemoryError as error:
        raise GeometryValidationError(
            "Feature attributes could not fit in memory. Select fewer features and try again."
        ) from error

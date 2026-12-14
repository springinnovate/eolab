"""Streaming polygon source reads with bounded per-feature geometry allocation."""

from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
import math
from time import monotonic
from pathlib import Path
from typing import Any
import sys

from affine import Affine
from numpy.typing import NDArray
from eolab_app.raster.reader import RasterDataset

from eolab_app.execution.bounded_process import ProcessResultWriter

import fiona
from fiona.model import to_dict
from fiona.transform import transform_geom
import numpy as np
from rasterio.features import geometry_mask
from rasterio.crs import CRS
from rasterio.warp import transform
from rasterio.windows import Window
from shapely.geometry import mapping, shape

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.catalog_selection import (
    ArtifactVectorSelection,
    CapturedVectorSelection,
    UploadedSelection,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
)
from eolab_app.raster.bounded_window import (
    prepare_raster_for_wgs84_bounds,
    BOUNDED_WGS84_DENSIFY_POINTS,
    NoRasterBoundsOverlapError,
    _polygon_rings,
    project_raster_polygons,
    BOUNDED_SOURCE_WINDOW_PADDING_PIXELS,
)
from eolab_app.raster.read_cancellation import require_active_raster_read
from eolab_app.raster.read_cancellation import RasterReadCancellationCheck
from eolab_app.raster.models import RasterAreaMask
from eolab_app.native_vector import (
    get_native_feature,
    iter_native_features,
    native_feature_properties,
    native_field_types,
    native_spatial_geometry,
    open_native_vector_layer,
)
from eolab_app.attribute_filter import (
    AttributeFilterError,
    matches_filter,
    validate_filter,
    ogr_predicate,
)
from eolab_app.calculated_fields import (
    CalculatedFieldError,
    evaluate_calculated_fields,
    required_source_fields,
    validate_calculated_fields,
)

# Existing native-read and projection budgets now bound actual streamed work
# and individual retained features, rather than admission by serialized GeoJSON.
MAX_SCANNED_FEATURES = 1_000_000
READ_SECONDS = 15.0
MAX_FEATURE_COORDINATES = 500_000


@dataclass(frozen=True)
class VectorReadLimits:
    """Bound elapsed time, feature work and memory for a native vector read.

    Attributes:
        seconds: Time allowed for consuming a feature stream.
        features: Maximum candidate features scanned from the source.
        coordinates_per_feature: Maximum coordinates in one source or projected feature.
        memory_bytes: Linux address-space allowance for a supervised summary.
    """

    seconds: float = READ_SECONDS
    features: int = MAX_SCANNED_FEATURES
    coordinates_per_feature: int = MAX_FEATURE_COORDINATES
    memory_bytes: int = 2 * 1024**3


def resolve_vector_file_selection(
    path: Path,
    selection: ArtifactVectorSelection | CapturedVectorSelection | UploadedSelection,
) -> ResolvedCatalogSelection:
    """Bind a private vector selection to its authorized original GeoPackage schema.

    Args:
        path: Original file retained and confined by its source owner.
        selection: Private source identity, native layer, filter and calculated fields.

    Returns:
        Original source and validated attribute programs for ordinary vector readers.

    Raises:
        SelectionUnavailableError: If the native layer cannot be read or its
            calculated fields or predicate do not match the original schema.
    """
    return bind_vector_file_selection(
        path, selection, read_vector_file_fields(path, selection.layerName)
    )


def read_vector_file_fields(path: Path, layer_name: str) -> dict[str, str]:
    """Read the original field names and types for one private GeoPackage layer.

    Args:
        path: Authorized and retained original file.
        layer_name: Exact native layer requested by the caller.

    Returns:
        The layer's original field names and Fiona field types.

    Raises:
        SelectionUnavailableError: If the original file or layer cannot be opened.
    """
    try:
        with fiona.open(path, layer=layer_name, enabled_drivers=["GPKG"]) as dataset:
            return dict(dataset.schema["properties"])
    except (fiona.errors.FionaError, OSError) as error:
        raise SelectionUnavailableError(
            "The selected vector result could not be read."
        ) from error


def bind_vector_file_selection(
    path: Path,
    selection: ArtifactVectorSelection | CapturedVectorSelection | UploadedSelection,
    fields: dict[str, str],
) -> ResolvedCatalogSelection:
    """Prepare the requested filter and calculated fields using the original layer schema.

    Args:
        path: Authorized and retained original file.
        selection: Private source, native layer and requested attribute programs.
        fields: Original field names and types from that immutable layer.

    Returns:
        Original source and validated attribute programs for ordinary vector readers.

    Raises:
        SelectionUnavailableError: If a calculated field or filter is invalid.
    """
    try:
        compiled = validate_calculated_fields(selection.calculated_fields, fields)
        calculated_names = frozenset(field.definition.name for field in compiled)
        validate_filter(
            selection.filter, {**fields, **dict.fromkeys(calculated_names, "float")}
        )
    except (CalculatedFieldError, AttributeFilterError) as error:
        raise SelectionUnavailableError(str(error)) from error
    return ResolvedCatalogSelection(
        selection,
        path,
        "GPKG",
        ogr_predicate(selection.filter, calculated_names),
        compiled,
    )


@contextmanager
def _source_collection(
    resolved: ResolvedCatalogSelection,
    *,
    ignore_geometry: bool = False,
    include_fields: tuple[str, ...] | None = None,
) -> Iterator[fiona.Collection]:
    """Open only the authorized native layer and sanitize external-driver failures.

    Args:
        resolved: Authorized immutable source file and native layer.
        ignore_geometry: Read attributes without decoding source geometry.
        include_fields: Attribute names to read, or None to retain all attributes.

    Yields:
        Original immutable native layer, closed when the context exits.

    Raises:
        SelectionUnavailableError: If the source or its driver cannot be read.
    """
    try:
        with fiona.open(
            resolved.path,
            enabled_drivers=[resolved.driver],
            layer=resolved.selection.layerName,
            ignore_geometry=ignore_geometry,
            include_fields=include_fields,
        ) as dataset:
            yield dataset
    except (fiona.errors.FionaError, OSError) as error:
        raise SelectionUnavailableError(
            "The catalog vector could not be read safely."
        ) from error


@contextmanager
def polygon_features(
    resolved: ResolvedCatalogSelection,
    bbox: tuple[float, float, float, float] | None = None,
    cancellation_requested: RasterReadCancellationCheck | None = None,
    *,
    limits: VectorReadLimits | None = VectorReadLimits(),
) -> Iterator[Iterator[dict[str, Any]]]:
    """Open the original dataset and yield exact WGS84 polygons, one at a time.

    Args:
        resolved: Authorized source and compiled attribute predicate.
        bbox: Conservative native-CRS candidate envelope, or no spatial filter.
        cancellation_requested: Optional callable returning True when the
                caller wants this work to stop. Checked between expensive steps;
                cancellation raises RasterReadCancelled.
        limits: Source-read budgets, or None for caller-supervised unlimited work.

    Yields:
        An iterator whose geometries never outlive the owning source context.

    Raises:
        GeometryValidationError: For invalid topology or actual read-work limits.
        SelectionUnavailableError: If a source component cannot be read.
    """
    with polygon_records(
        resolved,
        (),
        bbox,
        cancellation_requested,
        timeout_seconds=limits.seconds if limits else None,
        max_features=limits.features if limits else None,
        max_feature_coordinates=limits.coordinates_per_feature if limits else None,
    ) as records:
        yield (geometry for geometry, _ in records)


@contextmanager
def native_polygon_features(
    resolved: ResolvedCatalogSelection,
    bbox: tuple[float, float, float, float] | None = None,
    cancellation_requested: RasterReadCancellationCheck | None = None,
    *,
    limits: VectorReadLimits | None = VectorReadLimits(),
) -> Iterator[tuple[CRS, Iterator[dict[str, Any]]]]:
    """Stream filtered polygons in the CRS that defines their straight edges.

    Args:
        resolved: Authorized vector and attribute predicate.
        bbox: Optional native envelope for pruning candidates.
        cancellation_requested: Optional check between source records.
        limits: Source-read budgets, or None for unlimited Processing reads.

    Yields:
        The source CRS and selected polygon mappings valid inside the context.

    Raises:
        GeometryValidationError: If geometry or read limits are invalid.
        SelectionUnavailableError: If the vector cannot be opened.
    """
    with _native_polygon_records(
        resolved,
        (),
        bbox,
        cancellation_requested,
        timeout_seconds=limits.seconds if limits else None,
        max_features=limits.features if limits else None,
        max_feature_coordinates=limits.coordinates_per_feature if limits else None,
    ) as (source_crs, records, _):
        yield source_crs, (geometry for _, geometry, _ in records)


@contextmanager
def identified_native_polygons(
    resolved: ResolvedCatalogSelection,
    *,
    limits: VectorReadLimits | None = VectorReadLimits(),
) -> Iterator[tuple[CRS, Iterator[tuple[str, dict[str, Any]]], int | None]]:
    """Stream original IDs and polygons with the selected count when already known.

    Args:
        resolved: Authorized original source with its captured predicate.
        limits: Interactive work limits, or None for supervised Processing.

    Yields:
        The original CRS, (decimal feature ID, geometry) pairs and selected count.
        An attribute filter without precomputed matches has no total until the
        stream ends. The whole-layer count would include excluded features.

    Raises:
        GeometryValidationError: If a polygon or interactive work limit is invalid.
        SelectionUnavailableError: If the original source cannot be read.
    """
    with _native_polygon_records(
        resolved,
        (),
        None,
        None,
        timeout_seconds=limits.seconds if limits else None,
        max_features=limits.features if limits else None,
        max_feature_coordinates=limits.coordinates_per_feature if limits else None,
    ) as (crs, records, dataset):
        total = None
        if resolved.matches is not None:
            total = len(resolved.matches.ids)
        elif not resolved.selection.filter.active:
            total = len(dataset)
        yield crs, (
            (feature_id, geometry) for feature_id, geometry, _ in records
        ), total


@contextmanager
def polygon_records(
    resolved: ResolvedCatalogSelection,
    property_names: tuple[str, ...],
    bbox: tuple[float, float, float, float] | None = None,
    cancellation_requested: RasterReadCancellationCheck | None = None,
    *,
    timeout_seconds: float | None = READ_SECONDS,
    max_features: int | None = MAX_SCANNED_FEATURES,
    max_feature_coordinates: int | None = MAX_FEATURE_COORDINATES,
) -> Iterator[Iterator[tuple[dict[str, Any], dict[str, Any]]]]:
    """Stream validated WGS84 polygons and requested attributes from the original source.

    Geometry-only readers and readers needing attributes share the same source,
    filter, projection, cancellation and per-feature work limits. The caller
    owns validation of the selected attributes' domain meaning. A supervised
    caller can supply its own finite time budget; ordinary reads keep the default.
    Filtered GeoPackages scan attributes first and fetch geometry by the native
    feature ID only for matches. Other drivers keep sequential geometry reads;
    GeoPackage's indexed feature lookup avoids making those reads quadratic.

    Args:
        resolved: Authorized source and compiled attribute predicate.
        property_names: Source fields to include; absent fields are rejected.
        bbox: Conservative native-CRS candidate envelope, or no spatial filter.
        cancellation_requested: Optional request to stop between expensive steps.
        timeout_seconds: Positive finite elapsed-time budget, or None, for the open stream,
            including time spent by its consumer between yielded features. This
            is checked between features; callers must supervise native calls to
            interrupt a blocked driver. Feature and coordinate ceilings still apply.
        max_features: Candidate-feature ceiling, or None to consume the full stream.
        max_feature_coordinates: Per-feature coordinate ceiling, or None to validate
            coordinate values without limiting their count.

    Yields:
        An iterator of polygon/attribute pairs, valid only inside this context.

    Raises:
        ValueError: If the requested time budget is not a positive finite number.
        GeometryValidationError: If a requested field is missing or geometry/work limits fail.
        SelectionUnavailableError: If a source component cannot be read.
    """
    with _native_polygon_records(
        resolved,
        property_names,
        bbox,
        cancellation_requested,
        timeout_seconds=timeout_seconds,
        max_features=max_features,
        max_feature_coordinates=max_feature_coordinates,
    ) as (source_crs, records, _):
        if source_crs == CRS.from_epsg(4326):
            yield ((geometry, attributes) for _, geometry, attributes in records)
        else:
            yield (
                (
                    _wgs84_polygon(source_crs, geometry, max_feature_coordinates),
                    attributes,
                )
                for _, geometry, attributes in records
            )


def _wgs84_polygon(
    source_crs: CRS, geometry: dict[str, Any], max_coordinates: int | None
) -> dict[str, Any]:
    """Return a validated WGS84 representation for geographic feature consumers.

    Args:
        source_crs: Original vector coordinate reference system.
        geometry: Validated polygon in that system.
        max_coordinates: Maximum transformed positions, or None for unlimited work.

    Returns:
        A polygon or multipolygon in canonical longitude and latitude.

    Raises:
        GeometryValidationError: If the transformation produces invalid geometry.
    """
    return _validated_wgs84_polygon(
        transform_geom(
            source_crs.to_wkt(), "EPSG:4326", geometry, antimeridian_cutting=False
        ),
        max_coordinates,
    )


def _validated_wgs84_polygon(
    geometry: fiona.model.Geometry, max_coordinates: int | None
) -> dict[str, Any]:
    """Decode a Fiona transform result and check its coordinates and topology.

    Args:
        geometry: One polygon returned by the native coordinate operation.
        max_coordinates: Maximum transformed positions, or None for unlimited work.
    Returns:
        A valid polygon or multipolygon in canonical WGS84 bounds.
    Raises:
        GeometryValidationError: If the positions, topology or work limit fails.
    """
    projected = to_dict(geometry)
    _validate_native_polygon_coordinates(
        projected, max_coordinates, validate_wgs84_bounds=True
    )
    if not shape(projected).is_valid:
        raise GeometryValidationError(
            "Sampling requires valid polygons; repair the source first"
        )
    return projected


def project_polygon_batches_to_wgs84(
    source_crs: CRS, geometries: Iterator[dict[str, Any]]
) -> Iterator[dict[str, Any]]:
    """Project an entire selected polygon stream in order for an exhaustive read.

    Args:
        source_crs: CRS of polygons validated by the native feature reader.
        geometries: Selected original features from an open, unlimited read.
    Yields:
        Each WGS84 polygon with its original members, rings and coordinate dimension.
        Batching bounds read-ahead while allowing an individual large feature.
    Raises:
        GeometryValidationError: If an individual projected feature has invalid
            coordinates or topology.
    """
    if source_crs == CRS.from_epsg(4326):
        yield from geometries
        return
    source_wkt = source_crs.to_wkt()
    batch: list[dict[str, Any]] = []
    positions = 0
    batch_dimension = 0

    def project_batch() -> Iterator[dict[str, Any]]:
        """Transform the pending features with one Fiona coordinate operation.

        Yields:
            Individually validated polygons in the same order as the collection.
        Raises:
            GeometryValidationError: If a selected feature projects to invalid geometry.
        """
        try:
            collection = transform_geom(
                source_wkt,
                "EPSG:4326",
                {"type": "GeometryCollection", "geometries": batch},
                antimeridian_cutting=False,
            )
            members = collection.geometries or []
            extent = shape(collection).bounds
        except (fiona.errors.FionaError, ValueError):
            members, extent = [], None
        # GDAL can split or combine members while cutting at the dateline or
        # recovering a pole. Preserve the original operation for those sources.
        if (
            len(members) != len(batch)
            or extent is None
            or (
                extent[0] <= -170
                or extent[2] >= 170
                or extent[2] - extent[0] >= 180
                or extent[1] <= -80
                or extent[3] >= 80
            )
        ):
            for original in batch:
                yield _wgs84_polygon(source_crs, original, None)
            return
        for member in members:
            yield _validated_wgs84_polygon(member, None)

    for geometry in geometries:
        coordinates = geometry["coordinates"]
        parts = (coordinates,) if geometry["type"] == "Polygon" else coordinates
        count = sum(len(ring) for part in parts for ring in part)
        # GDAL promotes 2D members of a mixed collection to 3D.
        coordinate_dimension = next(
            (len(ring[0]) for part in parts for ring in part if ring), 0
        )
        if batch and (
            len(batch) >= 32
            or positions + count > 16_384
            or coordinate_dimension != batch_dimension
        ):
            yield from project_batch()
            batch.clear()
            positions = 0
        batch.append(geometry)
        positions += count
        batch_dimension = coordinate_dimension
    if batch:
        yield from project_batch()


@contextmanager
def _native_polygon_records(
    resolved: ResolvedCatalogSelection,
    property_names: tuple[str, ...],
    bbox: tuple[float, float, float, float] | None,
    cancellation_requested: RasterReadCancellationCheck | None,
    *,
    timeout_seconds: float | None,
    max_features: int | None,
    max_feature_coordinates: int | None,
) -> Iterator[
    tuple[CRS, Iterator[tuple[str, dict[str, Any], dict[str, Any]]], fiona.Collection]
]:
    """Read selected attributes and polygon edges in the original coordinate system.

    Args:
        resolved: Authorized original source and attribute predicate.
        property_names: Attribute fields to return with each polygon.
        bbox: Optional native envelope for pruning feature candidates.
        cancellation_requested: Optional cancellation predicate.
        timeout_seconds: Elapsed-time allowance, or None for unlimited reads.
        max_features: Candidate feature allowance, or None for unlimited reads.
        max_feature_coordinates: Coordinate allowance per feature, or None.

    Yields:
        The source CRS, an iterator of valid native IDs, geometries and attributes,
        and the open collection for reading native layer metadata inside this context.

    Raises:
        ValueError: If the elapsed-time allowance is invalid.
        GeometryValidationError: If a field, feature or work limit is invalid.
        SelectionUnavailableError: If the authorized vector cannot be read.
    """
    if timeout_seconds is not None and (
        type(timeout_seconds) not in (int, float)
        or not math.isfinite(timeout_seconds)
        or timeout_seconds <= 0
    ):
        raise ValueError("Vector read timeout must be a positive finite number")
    deadline = None if timeout_seconds is None else monotonic() + timeout_seconds
    with fiona.Env(
        OGR_CT_FORCE_TRADITIONAL_GIS_ORDER="YES", OSR_WKT_FORMAT="WKT2_2019"
    ):
        with ExitStack() as sources:
            dataset = sources.enter_context(_source_collection(resolved))
            fields = {
                **dataset.schema["properties"],
                **{
                    field.definition.name: "float"
                    for field in resolved.calculated_fields
                },
            }
            if set(property_names) - set(fields):
                raise GeometryValidationError(
                    "A requested attribute field is missing from the source"
                )
            validate_filter(resolved.selection.filter, fields)
            if not dataset.crs:
                raise GeometryValidationError(
                    "The catalog vector has no coordinate reference system"
                )
            source_crs = CRS.from_user_input(dataset.crs)
            is_wgs84 = source_crs == CRS.from_epsg(4326)
            native_candidates = None
            native_geometry_layer = None
            filtered_geopackage = (
                resolved.driver == "GPKG" and resolved.selection.filter.active
            )
            if filtered_geopackage or resolved.matches is not None:
                filter_fields = required_source_fields(
                    resolved.calculated_fields,
                    tuple(
                        dict.fromkeys(
                            [*resolved.selection.filter.fields, *property_names]
                        )
                    ),
                )
                native_candidates = sources.enter_context(
                    open_native_vector_layer(
                        resolved,
                        ignore_geometry=filtered_geopackage,
                        include_fields=filter_fields,
                        where=resolved.where,
                        bbox=bbox,
                    )
                )
                fields_to_read = native_field_types(native_candidates)
                if filtered_geopackage and bbox is None:
                    native_geometry_layer = sources.enter_context(
                        open_native_vector_layer(
                            resolved,
                            include_fields=(),
                        )
                    )

            def iterate() -> Iterator[tuple[str, dict[str, Any], dict[str, Any]]]:
                """Yield polygons and requested attributes within the source-read budget.

                Yields:
                    Original feature ID, validated geometry and selected attribute values.

                Raises:
                    GeometryValidationError: If geometry or actual read work exceeds limits.
                """
                options = {}
                if resolved.where:
                    options["where"] = resolved.where
                if bbox is not None:
                    options["bbox"] = bbox
                candidates = (
                    iter_native_features(native_candidates)
                    if native_candidates is not None
                    else dataset.filter(**options)
                )
                for count, feature in enumerate(candidates, 1):
                    require_active_raster_read(cancellation_requested)
                    if max_features is not None and count > max_features:
                        raise GeometryValidationError(
                            f"Vector reading exceeded its {max_features:,}-feature budget"
                        )
                    if deadline is not None and monotonic() > deadline:
                        raise GeometryValidationError(
                            f"Vector reading exceeded its {timeout_seconds:g}-second time budget after {count - 1:,} features"
                        )
                    native = native_candidates is not None
                    if (
                        resolved.matches is not None
                        and feature.GetFID() not in resolved.matches.ids
                    ):
                        continue
                    properties = (
                        native_feature_properties(feature, fields_to_read)
                        if native
                        else dict(feature.properties)
                    )
                    properties.update(
                        evaluate_calculated_fields(
                            resolved.calculated_fields, properties
                        )
                    )
                    if resolved.matches is None and not matches_filter(
                        resolved.selection.filter, properties
                    ):
                        continue
                    if native_geometry_layer is not None:
                        feature = get_native_feature(
                            native_geometry_layer, feature.GetFID()
                        )
                        if feature is None:
                            raise SelectionUnavailableError(
                                "A selected polygon could not be read from its source."
                            )
                    geometry = feature.GetGeometryRef() if native else feature.geometry
                    if geometry is None:
                        raise GeometryValidationError(
                            "Sampling requires non-null polygons"
                        )
                    raw = (
                        mapping(native_spatial_geometry(geometry))
                        if native
                        else to_dict(geometry)
                    )
                    _validate_native_polygon_coordinates(
                        raw, max_feature_coordinates, validate_wgs84_bounds=is_wgs84
                    )
                    if not shape(raw).is_valid:
                        raise GeometryValidationError(
                            "Sampling requires valid polygons; repair the source first"
                        )
                    yield str(feature.GetFID() if native else feature.id), raw, {
                        name: properties[name] for name in property_names
                    }

            yield source_crs, iterate(), dataset


def _validate_native_polygon_coordinates(
    geometry: dict[str, Any],
    max_coordinates: int | None,
    *,
    validate_wgs84_bounds: bool,
) -> None:
    """Validate Fiona polygon rings without visiting every scalar in Python.

    Fiona has already decoded Polygon/MultiPolygon coordinate nesting into native
    numeric ring arrays. Unlike arbitrary user GeoJSON, this boundary does not
    need recursive sequence/type discovery. NumPy checks every ordinate, including
    Z, while retaining the reader's coordinate ceiling and canonical WGS84 bounds.

    Args:
        geometry: Polygon geometry decoded or transformed by Fiona.
        max_coordinates: Per-feature coordinate ceiling, or None for unlimited work.
        validate_wgs84_bounds: Require canonical longitude/latitude after projection.

    Raises:
        GeometryValidationError: For nonpolygons, malformed or nonfinite coordinates,
            noncanonical WGS84 positions, or an exceeded coordinate ceiling.
    """
    if geometry["type"] == "Polygon":
        polygons = [geometry["coordinates"]]
    elif geometry["type"] == "MultiPolygon":
        polygons = geometry["coordinates"]
    else:
        raise GeometryValidationError(
            "Sampling requires valid polygons; repair the source first"
        )
    count = 0
    for polygon in polygons:
        for ring in polygon:
            count += len(ring)
            if max_coordinates is not None and count > max_coordinates:
                kind = "transformed" if validate_wgs84_bounds else "source"
                raise GeometryValidationError(
                    f"A {kind} feature exceeds the bounded coordinate buffer"
                )
            try:
                coordinates = np.asarray(ring)
                finite = np.isfinite(coordinates).all()
            except (TypeError, ValueError) as error:
                raise GeometryValidationError(
                    "Selection has malformed coordinates"
                ) from error
            if coordinates.size == 0:
                continue
            if coordinates.ndim != 2 or coordinates.shape[1] < 2 or not finite:
                raise GeometryValidationError(
                    "Selection coordinates must contain finite positions"
                )
            if validate_wgs84_bounds and (
                (coordinates[:, 0] < -180).any()
                or (coordinates[:, 0] > 180).any()
                or (coordinates[:, 1] < -90).any()
                or (coordinates[:, 1] > 90).any()
            ):
                raise GeometryValidationError(
                    "Selection geometry is outside canonical WGS 84 bounds"
                )


def count_selected_features(
    resolved: ResolvedCatalogSelection,
    cancellation_requested: RasterReadCancellationCheck | None = None,
    *,
    limits: VectorReadLimits | None = VectorReadLimits(),
) -> dict[str, int]:
    """Count matching features without reading or validating polygon geometry.

    The native predicate narrows candidates; exact attribute comparisons retain
    the same selection used by polygon readers. Geometry is checked when an
    outline or calculation reads it. Inactive predicates use the native layer
    count without traversing features or evaluating calculated fields.

    Args:
        resolved: Authorized immutable source and feature filter.
        cancellation_requested: Optional request to stop after the native count
            or between records.
        limits: Time and actual candidate-feature budgets, or None for supervised
            work. A native count does not consume the candidate-feature budget.

    Returns:
        Exact matched and whole-layer feature counts.

    Raises:
        GeometryValidationError: No features match, or reading exceeds its budget.
        AttributeFilterError: A filter does not match the source's attribute schema.
        SelectionUnavailableError: The native source cannot be read.
        RasterReadCancelled: The caller cancelled the selection.
    """
    if resolved.matches is not None:
        require_active_raster_read(cancellation_requested)
        if not resolved.matches.ids:
            raise GeometryValidationError("No matching polygon features; change the filter")
        return resolved.matches.counts
    deadline = monotonic() + limits.seconds if limits else None
    fields = required_source_fields(
        resolved.calculated_fields,
        resolved.selection.filter.fields,
    )
    matched = 0
    with _source_collection(
        resolved, ignore_geometry=True, include_fields=fields
    ) as dataset:
        validate_filter(
            resolved.selection.filter,
            {
                **dataset.schema["properties"],
                **{
                    field.definition.name: "float"
                    for field in resolved.calculated_fields
                },
            },
        )
        total = len(dataset)
        if not resolved.selection.filter.active:
            require_active_raster_read(cancellation_requested)
            if deadline is not None and monotonic() > deadline:
                raise GeometryValidationError(
                    f"Vector reading exceeded its {limits.seconds:g}-second time budget after 0 features"
                )
            matched = total
        else:
            options = {"where": resolved.where} if resolved.where else {}
            for count, feature in enumerate(dataset.filter(**options), 1):
                require_active_raster_read(cancellation_requested)
                if limits is not None and count > limits.features:
                    raise GeometryValidationError(
                        f"Vector reading exceeded its {limits.features:,}-feature budget"
                    )
                if deadline is not None and monotonic() > deadline:
                    raise GeometryValidationError(
                        f"Vector reading exceeded its {limits.seconds:g}-second time budget after {count - 1:,} features"
                    )
                properties = dict(feature.properties)
                properties.update(
                    evaluate_calculated_fields(resolved.calculated_fields, properties)
                )
                matched += int(matches_filter(resolved.selection.filter, properties))
    if not matched:
        raise GeometryValidationError("No matching polygon features; change the filter")
    return {"matched": matched, "total": total}


def selection_summary(
    resolved: ResolvedCatalogSelection,
    cancellation_requested: RasterReadCancellationCheck | None = None,
    *,
    limits: VectorReadLimits | None = VectorReadLimits(),
    allow_empty: bool = False,
) -> dict[str, Any]:
    """Measure exact bounds/counts without collecting coordinates.

    Args:
        resolved: Authorized immutable selection.
        cancellation_requested: Optional cancellation predicate.
        limits: Source-read budgets, or None for caller-supervised unlimited work.
        allow_empty: Return zero matches and no bounds for a readable empty selection.

    Returns:
        Bounds, counts, and measured coordinate/ring work.

    Raises:
        GeometryValidationError: If no polygon matches and empty results are disabled,
            or reading is invalid.
    """
    bounds = [math.inf, math.inf, -math.inf, -math.inf]
    matched = coordinates = rings = 0
    with polygon_features(
        resolved, cancellation_requested=cancellation_requested, limits=limits
    ) as features:
        for geometry in features:
            matched += 1
            groups = _polygon_rings(geometry)
            rings += len(groups)
            for ring in groups:
                coordinates += len(ring)
                for x, y in ring:
                    bounds[0] = min(bounds[0], x)
                    bounds[1] = min(bounds[1], y)
                    bounds[2] = max(bounds[2], x)
                    bounds[3] = max(bounds[3], y)
    if not matched and not allow_empty:
        raise GeometryValidationError("No matching polygon features; change the filter")
    with _source_collection(resolved) as dataset:
        total = len(dataset)
    return {
        "bbox": tuple(bounds) if matched else None,
        "matched": matched,
        "total": total,
        "coordinates": coordinates,
        "rings": rings,
    }


def native_bbox_for_grid(
    resolved: ResolvedCatalogSelection,
    crs: CRS | str,
    affine: Affine,
    out_shape: tuple[int, int],
) -> tuple[float, float, float, float] | None:
    """Return a conservative native-source filter for separable WGS84 grids.

    EPSG:4326, 3857 and 6933 have monotone, separate x/y transformations
    within the supported canonical world. An affine window's corner envelope,
    padded by a pixel, therefore contains its entire WGS84 footprint. Other
    transformations deliberately use an unrestricted candidate stream: sampled
    transformed bounds alone do not prove containment of a curved boundary.

    Args:
        resolved: Authorized vector source.
        crs: Raster grid CRS.
        affine: Affine of the exact numeric window.
        out_shape: Numeric window rows and columns.

    Returns:
        Native-source envelope, or None when containment is not established.
    """
    crs = CRS.from_user_input(crs)
    if crs.to_epsg() not in {4326, 3857, 6933}:
        return None
    h, w = out_shape
    points = [affine * p for p in ((-1, -1), (w + 1, -1), (w + 1, h + 1), (-1, h + 1))]
    xs, ys = transform(crs, "EPSG:4326", [p[0] for p in points], [p[1] for p in points])
    if not all(math.isfinite(v) for v in (*xs, *ys)) or max(xs) - min(xs) >= 180:
        return None
    # A native window outside the canonical world can wrap every corner back
    # inside it. Check the native domain before trusting inverse corner bounds.
    world_x, world_y = transform("EPSG:4326", crs, [-180, 180], [-90, 90])
    if (
        min(p[0] for p in points) < min(world_x)
        or max(p[0] for p in points) > max(world_x)
        or min(p[1] for p in points) < min(world_y)
        or max(p[1] for p in points) > max(world_y)
    ):
        return None
    return native_bbox_for_wgs84_bounds(resolved, (min(xs), min(ys), max(xs), max(ys)))


def selection_edges_are_wgs84(resolved: ResolvedCatalogSelection) -> bool:
    """Check whether a selection's original straight edges use WGS84 coordinates.

    Args:
        resolved: Authorized source whose layer metadata can be read.

    Returns:
        Whether geographic vertex bounds enclose all native polygon edges.

    Raises:
        SelectionUnavailableError: If the authorized layer cannot be opened.
    """
    with _source_collection(resolved) as source:
        return source.crs.to_epsg() == 4326


def native_bbox_for_wgs84_bounds(
    resolved: ResolvedCatalogSelection,
    bounds: tuple[float, float, float, float],
) -> tuple[float, float, float, float] | None:
    """Use a geographic query envelope to restrict reads of a WGS84 vector source.

    Other source projections retain an unrestricted candidate stream because
    transforming only the envelope corners can omit curved boundary extrema.

    Args:
        resolved: Authorized original vector source.
        bounds: West, south, east and north in WGS84 degrees.

    Returns:
        Envelope padded by one floating-point step, or None for noncanonical
        bounds or a source whose coordinate system needs transformation.
    """
    west, south, east, north = bounds
    if not (
        -180 <= west < east <= 180 and -90 <= south < north <= 90 and east - west < 180
    ):
        return None
    if not selection_edges_are_wgs84(resolved):
        return None
    return (
        math.nextafter(west, -math.inf),
        math.nextafter(south, -math.inf),
        math.nextafter(east, math.inf),
        math.nextafter(north, math.inf),
    )


# Per retained feature: allow for its outer list pointer and the unused
# capacity Python allocates when that list grows. This is an allowance, not
# an assertion that every list entry occupies exactly 64 bytes.
RETAINED_LIST_ENTRY_ALLOWANCE_BYTES = 64


class ProjectedGeometryMemoryError(ValueError):
    """The caller's calculation-local polygon memory allowance was exhausted."""


def _estimate_geometry_memory_bytes(value: object) -> int:
    """Estimate RAM used by a geometry dictionary and its nested values.

    Add the sizes of the Python dictionaries, lists, tuples, strings and numbers
    holding the geometry. This lets the rasterizer check its polygon RAM limit.
    Shared objects are counted each time they appear, so the estimate may be
    larger than their actual allocation. It excludes GDAL allocations and is
    not a measurement of the process's total RAM.

    Args:
        value: A projected GeoJSON geometry or a nested value within it.

    Returns:
        Estimated RAM usage in bytes, including nested objects.
    """
    total = sys.getsizeof(value)
    if isinstance(value, dict):
        total += sum(
            _estimate_geometry_memory_bytes(key)
            + _estimate_geometry_memory_bytes(child)
            for key, child in value.items()
        )
    elif isinstance(value, (tuple, list)):
        total += sum(_estimate_geometry_memory_bytes(child) for child in value)
    return total


class PolygonRasterizer:
    """Project filtered vector polygons and rasterize them onto raster tile grids.

    Polygons can be retained within a caller-provided memory budget or read
    and projected for each tile. Close the rasterizer to release retained
    polygons and prevent further use.
    """

    def __init__(
        self,
        dataset: RasterDataset,
        filtered_vector: ResolvedCatalogSelection,
        maximum_coordinates: int | None,
        cancellation_requested: RasterReadCancellationCheck | None = None,
        *,
        max_retained_polygon_bytes: int | None = 0,
        read_limits: VectorReadLimits | None = VectorReadLimits(),
    ) -> None:
        """Find the raster window covering filtered polygons and optionally keep them.

        Args:
            dataset: Open raster whose CRS and pixel grid the polygons will use.
            filtered_vector: Vector source and filter identifying the features to read.
            maximum_coordinates: Maximum coordinate positions in one projected
                feature; None keeps the normal edge spacing without a count ceiling.
            cancellation_requested: Optional cancellation predicate.
            max_retained_polygon_bytes: Maximum estimated RAM, in bytes, for all
                polygons retained by this rasterizer.
                Zero reads/projects polygons again for each mask. A positive limit retains exact
                polygons until close(); None retains them without estimating memory.
            read_limits: Source-read budgets, or None for caller-supervised unlimited work.

        Raises:
            ProjectedGeometryMemoryError: If projected polygons cannot fit.
            NoRasterBoundsOverlapError: If all polygons miss the raster.
            ValueError: If a source feature cannot fit the projection buffer.
        """
        self.dataset = dataset
        self.filtered_vector = filtered_vector
        self.maximum_coordinates = maximum_coordinates
        self.cancellation_requested = cancellation_requested
        self.read_limits = read_limits
        # None means reread/project features for each mask. An empty list
        # enables retention; each entry stores a feature's pixel-space bounds
        # and its polygons projected into the raster CRS.
        self._retained: (
            list[
                tuple[tuple[float, float, float, float], tuple[dict[str, object], ...]]
            ]
            | None
        ) = ([] if max_retained_polygon_bytes != 0 else None)
        self.retained_bytes = (
            sys.getsizeof(self._retained) if self._retained is not None else 0
        )
        self._closed = False
        try:
            self.densify = BOUNDED_WGS84_DENSIFY_POINTS
            if maximum_coordinates is not None:
                summary = selection_summary(
                    filtered_vector, cancellation_requested, limits=read_limits
                )
                prepare_raster_for_wgs84_bounds(dataset, summary["bbox"])
                segments = summary["coordinates"] - summary["rings"]
                self.densify = min(
                    BOUNDED_WGS84_DENSIFY_POINTS,
                    max(0, (maximum_coordinates - summary["rings"]) // segments - 1),
                )
            left = top = math.inf
            right = bottom = -math.inf
            inverse = ~dataset.transform
            with native_polygon_features(
                filtered_vector,
                cancellation_requested=cancellation_requested,
                limits=read_limits,
            ) as (source_crs, features):
                if dataset.crs == source_crs:
                    self.densify = 0
                for geometry in features:
                    # The callback returns True when this work is cancelled.
                    # Stop before allocating/projecting another feature.
                    require_active_raster_read(cancellation_requested)
                    if (
                        self._retained is not None
                        and max_retained_polygon_bytes is not None
                    ):
                        rings = _polygon_rings(geometry)
                        count = sum(len(ring) - 1 for ring in rings) * (
                            self.densify + 1
                        ) + len(rings)
                        # Coordinate tuples/floats, projection temporaries, ring and
                        # feature containers; reserve before expanding this feature.
                        projection_working_bytes = (
                            count * 256 + len(rings) * 1024 + 4096
                        )
                        if (
                            self.retained_bytes + projection_working_bytes
                            > max_retained_polygon_bytes
                        ):
                            raise ProjectedGeometryMemoryError(
                                "Selected polygons exceed the retained geometry allowance"
                            )
                    projected_group = self.project(geometry, source_crs)
                    # Projection can take time. Check again before walking all
                    # projected coordinates and retaining the feature.
                    require_active_raster_read(cancellation_requested)
                    feature_left = feature_top = math.inf
                    feature_right = feature_bottom = -math.inf
                    for projected in projected_group:
                        for ring in _polygon_rings(projected):
                            for position in ring:
                                x, y = inverse * position
                                feature_left = min(feature_left, x)
                                feature_top = min(feature_top, y)
                                feature_right = max(feature_right, x)
                                feature_bottom = max(feature_bottom, y)
                    left, top = min(left, feature_left), min(top, feature_top)
                    right, bottom = max(right, feature_right), max(
                        bottom, feature_bottom
                    )
                    if self._retained is not None:
                        entry = (
                            (feature_left, feature_top, feature_right, feature_bottom),
                            projected_group,
                        )
                        retained_feature_bytes = (
                            0
                            if max_retained_polygon_bytes is None
                            else (
                                _estimate_geometry_memory_bytes(entry)
                                + RETAINED_LIST_ENTRY_ALLOWANCE_BYTES
                            )
                        )
                        if (
                            max_retained_polygon_bytes is not None
                            and self.retained_bytes + retained_feature_bytes
                            > max_retained_polygon_bytes
                        ):
                            raise ProjectedGeometryMemoryError(
                                "Selected polygons exceed the retained geometry allowance"
                            )
                        self._retained.append(entry)
                        self.retained_bytes += retained_feature_bytes
            if left == math.inf:
                raise NoRasterBoundsOverlapError
            self.pixel_bounds = (left, top, right, bottom)
            pad = BOUNDED_SOURCE_WINDOW_PADDING_PIXELS
            left, top = max(0, math.floor(left) - pad), max(0, math.floor(top) - pad)
            right, bottom = min(dataset.width, math.ceil(right) + pad), min(
                dataset.height, math.ceil(bottom) + pad
            )
            if left >= right or top >= bottom:
                raise NoRasterBoundsOverlapError
            self.source_window = Window(left, top, right - left, bottom - top)
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        """Release retained polygons and prevent use after the calculation ends."""
        if self._retained is not None:
            self._retained.clear()
        self.retained_bytes = 0
        self._closed = True

    def project(
        self, geometry: dict[str, Any], source_crs: CRS | str = "EPSG:4326"
    ) -> tuple[dict[str, object], ...]:
        """Transform the original edges of one feature into the raster CRS.

        Args:
            geometry: Polygon or multipolygon in its source coordinate system.
            source_crs: CRS in which the polygon's edges are straight.

        Returns:
            GeoJSON polygon dictionaries in the raster CRS. Edges are subdivided
            in their native CRS to follow curved edges at this raster's resolution.
            The resulting geometry covers the complete feature.

        Raises:
            ValueError: If projection would exceed the coordinate-count limit.
        """
        rings = _polygon_rings(geometry)
        count = sum(len(r) - 1 for r in rings) * (self.densify + 1) + len(rings)
        if self.maximum_coordinates is not None and count > self.maximum_coordinates:
            raise ValueError("A feature exceeds the transformed-coordinate buffer")
        return project_raster_polygons(
            self.dataset,
            (geometry,),
            self.maximum_coordinates,
            source_crs=source_crs,
            maximum_output_coordinates=self.maximum_coordinates,
            initial_edge_points=self.densify,
        )

    def iter_projected_polygons(self) -> Iterator[dict[str, object]]:
        """Yield the prepared polygons without copying their coordinates.

        Yields:
            Prepared polygons in the source raster's coordinate system.

        Raises:
            ValueError: If polygons were not retained or have been released.
            RasterReadCancelled: If the caller cancels during iteration.
        """
        if self._closed:
            raise ValueError("Selected polygons have been released")
        if self._retained is None:
            raise ValueError("Projected polygons were not retained")
        for _, polygons in self._retained:
            require_active_raster_read(self.cancellation_requested)
            yield from polygons

    def rasterize(
        self,
        out_shape: tuple[int, int],
        affine: Affine,
        all_touched: bool,
    ) -> NDArray[np.bool_]:
        """Create a Boolean mask of selected polygons on a raster tile's grid.

        Reuse retained projected polygons when available; otherwise read and
        project the selected features for this tile.

        Args:
            out_shape: Number of rows and columns in the output mask.
            affine: Mapping from tile pixel coordinates to the raster CRS.
            all_touched: Include every pixel touched by a polygon when True;
                otherwise use Rasterio's default pixel-center inclusion rule.

        Returns:
            Boolean inclusion mask, counting overlaps once and preserving holes.
            True marks included pixels; False marks excluded pixels.

        Raises:
            ValueError: If source geometry or bounded reading is invalid.
        """
        if self._closed:
            raise ValueError("Selected polygons have been released")
        require_active_raster_read(self.cancellation_requested)
        inside = np.zeros(out_shape, dtype=bool)
        if self._retained is not None:
            # A conservative tile envelope in source pixels avoids rasterizing
            # distant features without a spatial index or changing tile edges.
            height, width = out_shape
            to_pixels = ~self.dataset.transform * affine
            corners = [
                to_pixels * point
                for point in (
                    (-1, -1),
                    (width + 1, -1),
                    (width + 1, height + 1),
                    (-1, height + 1),
                )
            ]
            left, right = min(p[0] for p in corners), max(p[0] for p in corners)
            top, bottom = min(p[1] for p in corners), max(p[1] for p in corners)
            for bounds, projected in self._retained:
                require_active_raster_read(self.cancellation_requested)
                if (
                    bounds[2] < left
                    or bounds[0] > right
                    or bounds[3] < top
                    or bounds[1] > bottom
                ):
                    continue
                feature_mask = geometry_mask(
                    projected,
                    out_shape=out_shape,
                    transform=affine,
                    all_touched=all_touched,
                    invert=True,
                )
                inside |= feature_mask
                del feature_mask
            return inside
        bbox = native_bbox_for_grid(
            self.filtered_vector, self.dataset.crs, affine, out_shape
        )
        with native_polygon_features(
            self.filtered_vector,
            bbox,
            self.cancellation_requested,
            limits=self.read_limits,
        ) as (source_crs, features):
            for geometry in features:
                projected = self.project(geometry, source_crs)
                feature_mask = geometry_mask(
                    projected,
                    out_shape=out_shape,
                    transform=affine,
                    all_touched=all_touched,
                    invert=True,
                )
                inside |= feature_mask
                del feature_mask
        return inside


def pixels_inside_area(
    selected_polygons: tuple[dict[str, object], ...] | RasterAreaMask,
    *,
    out_shape: tuple[int, int],
    transform: Affine,
    all_touched: bool,
) -> NDArray[np.bool_]:
    """Return a boolean inclusion mask for polygons on the supplied raster grid.

    Args:
        selected_polygons: Polygon coordinates in the raster CRS, or a reader that
            projects selected catalog features into that CRS.
        out_shape: Number of rows and columns in the output mask.
        transform: Mapping from output pixel coordinates to the raster CRS.
        all_touched: Include every pixel touched by a polygon when True;
            otherwise use Rasterio's default pixel-center inclusion rule.

    Returns:
        Boolean array with out_shape dimensions: True for included pixels
        and False for excluded pixels.

    Raises:
        ValueError: If source geometry or bounded reading is invalid.
    """
    if not isinstance(selected_polygons, tuple):
        return selected_polygons.rasterize(out_shape, transform, all_touched)
    inside = geometry_mask(
        selected_polygons,
        out_shape=out_shape,
        transform=transform,
        all_touched=all_touched,
        invert=True,
    )
    return inside


@contextmanager
def _limit_memory(maximum_bytes: int | None = 2 * 1024**3) -> Iterator[None]:
    """Bound Linux selection memory without changing later operations' limits.

    Args:
        maximum_bytes: Address-space ceiling, or None to leave OS policy unchanged.

    Yields:
        Control with at most 2 GiB of address space, respecting stricter existing
        limits. The original soft limit is restored on success and failure; the
        process hard limit is never changed.

    Raises:
        OSError: If the operating system cannot apply or restore the limit.
        ValueError: If the operating system rejects the configured limit.
    """
    if maximum_bytes is None or sys.platform != "linux":
        yield
        return
    import resource

    previous = resource.getrlimit(resource.RLIMIT_AS)
    ceiling = min(
        [maximum_bytes]
        + [value for value in previous if value != resource.RLIM_INFINITY]
    )
    resource.setrlimit(resource.RLIMIT_AS, (ceiling, previous[1]))
    try:
        yield
    finally:
        resource.setrlimit(resource.RLIMIT_AS, previous)


def summary_process(
    writer: ProcessResultWriter,
    resolved: ResolvedCatalogSelection,
    limits: VectorReadLimits | None = VectorReadLimits(),
    allow_empty: bool = False,
) -> None:
    """Measure direct-source metadata in a supervised native process.

    Args:
        writer: Supervisor-owned result channel.
        resolved: Authorized original source and predicate.
        limits: Read and memory budgets, or None for caller-supervised unlimited work.
        allow_empty: Return metadata with no bounds when no polygon matches.
    """
    try:
        with _limit_memory(limits.memory_bytes if limits else None):
            result = selection_summary(resolved, limits=limits, allow_empty=allow_empty)
        writer.put((True, result))
    except (GeometryValidationError, SelectionUnavailableError) as error:
        writer.put((False, str(error)))
    except Exception:
        writer.put((False, "The catalog selection could not be read safely"))

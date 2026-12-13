"""Find whole target features that intersect the selected original polygons."""

import sqlite3
from collections.abc import Awaitable, Callable, Generator, Iterable, Iterator, Mapping
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass, replace
from math import pi
from time import monotonic
from typing import TYPE_CHECKING, Any

import fiona
from pyproj import Transformer
from shapely import STRtree, get_num_coordinates, prepare
from shapely.errors import GEOSException
from shapely.geometry import shape
from shapely.geometry.base import BaseGeometry

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.bounded_vector import VectorReadLimits, _limit_memory, _source_collection
from eolab_app.execution.bounded_process import ProcessDeadlineError, ProcessResultWriter, run_bounded_process
from eolab_app.calculated_fields import evaluate_calculated_fields
from eolab_app.attribute_filter import matches_filter
from eolab_app.catalog_selection import (
    FeatureMatches,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
    DrawingSelection,
    VectorFilter,
    ModelVectorSelection,
)
from eolab_app.polygon_areas import SummaryPolygon

from eolab_app.native_vector import (
    get_native_feature,
    iter_native_features,
    native_feature_properties,
    native_field_types,
    native_spatial_geometry,
    open_native_vector_layer,
)

if TYPE_CHECKING:
    from osgeo import ogr, osr

IntersectionLayer = ResolvedCatalogSelection | tuple[SummaryPolygon, ...]
"""An authorized original vector layer or committed WGS84 drawings, in browser order."""

_Envelope = tuple[float, float, float, float]
"""West, south, east and north in the coordinate system of the read."""


@dataclass(frozen=True)
class _SourceLasso:
    """A lasso with straight edges in the original layer's horizontal coordinates.

    Attributes:
        polygon: Projected outline used for both the index lookup and exact test.
        domain: Single-world source bounds when coordinates can repeat by longitude.
        to_wgs84: Forward transform for wrapped features or additional WGS84 predicates.
    """

    polygon: BaseGeometry
    domain: _Envelope | None
    to_wgs84: "ogr.GeomTransformer | None"

    def comparison_pair(
        self, geometry: BaseGeometry, wgs84_area: BaseGeometry
    ) -> tuple[BaseGeometry, BaseGeometry]:
        """Choose one coordinate system for both intersection and full coverage.

        Args:
            geometry: Original normalized points, lines or polygons in source coordinates.
            wgs84_area: Original drawing for a feature outside the single-world domain.

        Returns:
            Lasso and feature in native coordinates, or WGS84 for a longitude wrap.

        Raises:
            fiona.errors.TransformError: A wrapped feature cannot be projected.
            GEOSException: The feature and drawing cannot be compared.
        """
        if self.domain is not None:
            west, south, east, north = geometry.bounds
            left, bottom, right, top = self.domain
            if west <= left or south <= bottom or east >= right or north >= top:
                return wgs84_area, _transform_geometry(geometry, self.to_wgs84)
        return self.polygon, geometry


def _project_lasso(area: BaseGeometry, crs: fiona.crs.CRS) -> _SourceLasso | None:
    """Project the drawing's vertices once for exact intersections in the layer's CRS.

    Args:
        area: Validated WGS84 drawing.
        crs: Coordinate system of the authorized original layer.

    Returns:
        A prepared source polygon, or None to compare in WGS84 when the drawing
        crosses a coordinate seam or cannot be represented as a valid polygon.

    Raises:
        GEOSException: The projected drawing cannot be decoded or prepared.
    """
    from osgeo import ogr, osr

    if not crs:
        return None
    west, south, east, north = area.bounds
    if east - west >= 180:
        return None
    epsg = crs.to_epsg()
    if epsg == 4326:
        prepare(area)
        return _SourceLasso(area, None, None)
    domain = None
    if crs.is_geographic:
        half_turn = pi / crs.units_factor[1]
        domain = (-half_turn, -half_turn / 2, half_turn, half_turn / 2)
    elif epsg in (3857, 6933):
        projection = Transformer.from_crs(4326, epsg, always_xy=True)
        world = projection.target_crs.area_of_use.bounds
        if south < world[1] or north > world[3]:
            return None
        domain = projection.transform_bounds(*world, errcheck=True)
    try:
        with osr.ExceptionMgr():
            transform = _wgs84_coordinate_transform(crs.to_wkt())
            inverse = transform.GetInverse()
            if inverse is None:
                return None
            native = _transform_geometry(area, ogr.GeomTransformer(inverse))
    except (RuntimeError, fiona.errors.TransformError):
        return None
    if (
        native.geom_type not in {"Polygon", "MultiPolygon"}
        or native.is_empty
        or not native.is_valid
    ):
        return None
    if (
        domain is not None
        and native.bounds[2] - native.bounds[0] >= (domain[2] - domain[0]) / 2
    ):
        return None
    prepare(native)
    return _SourceLasso(native, domain, ogr.GeomTransformer(transform))


@contextmanager
def _indexed_candidates(
    target: ResolvedCatalogSelection, lasso: _SourceLasso
) -> Iterator[Iterator[int] | None]:
    """Stream overlapping GeoPackage envelope IDs before reading their geometries.

    Args:
        target: Authorized original vector layer held by the requesting owner.
        lasso: Drawing already projected into the layer's coordinates.

    Yields:
        Native IDs whose stored bounds overlap the drawing's native bounds.
        None requests a scan when an index is unavailable or would omit a
        feature stored outside the normal longitude range.

    Raises:
        SelectionUnavailableError: If the source's spatial index cannot be read.
    """
    if target.driver != "GPKG":
        yield None
        return
    try:
        with closing(
            sqlite3.connect(target.path.resolve().as_uri() + "?mode=ro", uri=True)
        ) as index:
            if (
                index.execute(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gpkg_extensions'"
                ).fetchone()
                is None
            ):
                yield None
                return
            row = index.execute(
                """SELECT schema.name FROM gpkg_extensions AS extension
                JOIN sqlite_schema AS schema
                  ON schema.name = 'rtree_' || extension.table_name || '_' || extension.column_name
                JOIN gpkg_geometry_columns AS geometry
                  ON geometry.table_name = extension.table_name AND geometry.column_name = extension.column_name
                WHERE extension.table_name = ? AND extension.extension_name = 'gpkg_rtree_index'
                  AND schema.type = 'table'""",
                (target.selection.layerName,),
            ).fetchone()
            if row is None:
                yield None
                return
            table = '"' + row[0].replace('"', '""') + '"'
            # Each arm can prune the R-tree. A wrapped feature may intersect the
            # drawing even though its stored envelope is in a different world.
            if (
                lasso.domain is not None
                and index.execute(
                    f"""SELECT 1 FROM {table} WHERE minx <= ?
                UNION ALL SELECT 1 FROM {table} WHERE miny <= ?
                UNION ALL SELECT 1 FROM {table} WHERE maxx >= ?
                UNION ALL SELECT 1 FROM {table} WHERE maxy >= ? LIMIT 1""",
                    lasso.domain,
                ).fetchone()
                is not None
            ):
                yield None
                return
            with closing(
                index.execute(
                    f"SELECT id FROM {table} WHERE maxx >= ? AND maxy >= ? AND minx <= ? AND miny <= ?",
                    lasso.polygon.bounds,
                )
            ) as rows:
                yield (row[0] for row in rows)
    except sqlite3.Error as error:
        raise SelectionUnavailableError(
            "The GeoPackage spatial index could not be read."
        ) from error


async def bind_intersections(
    target: ResolvedCatalogSelection,
    read_layer: Callable[[ModelVectorSelection | DrawingSelection], Awaitable[IntersectionLayer]],
    *, limits: VectorReadLimits | None = VectorReadLimits(),
    compare: Callable[[IntersectionLayer, dict[str, IntersectionLayer], VectorFilter], Awaitable[FeatureMatches]] | None = None,
) -> ResolvedCatalogSelection:
    """Evaluate spatial conditions against original files while their owners hold access.

    Args:
        target: Selected vector with the untouched field and spatial conditions.
        read_layer: Open an authorized reference with its own current filter bound.
            The caller keeps the files available until this function returns.
        limits: Interactive reading budgets or None for a retained Processing job.
        compare: Caller-owned scheduler for native comparisons, or an independently supervised process.

    Returns:
        The original target with the final matching IDs and whole-layer count.

    Raises:
        GeometryValidationError: If a native comparison fails or exceeds its budget.
        SelectionUnavailableError: If a referenced view or its authorization is unavailable.
        asyncio.CancelledError: After an in-flight comparison stops using its files.
    """
    conditions = target.selection.filter.intersections
    if not target.selection.filter.needs_spatial_read:
        return target
    original = replace(target, where=None, selection=target.selection.model_copy(update={"filter": VectorFilter()}))
    boundaries = {str(rule.layerId): await read_layer(rule.source) for rule in conditions}
    predicate = target.selection.filter
    matches = (await compare(original, boundaries, predicate) if compare
               else await read_intersection(original, boundaries, predicate, limits=limits))
    return replace(target, matches=matches)


async def read_intersection(
    target: IntersectionLayer, boundaries: dict[str, IntersectionLayer], predicate: VectorFilter,
    *, limits: VectorReadLimits | None = VectorReadLimits(),
) -> FeatureMatches:
    """Read filtered features in a cancellable process while the caller holds the original files.

    Args:
        target: Original features with the target filter removed.
        boundaries: Authorized polygon views with their own filters applied.
        predicate: Complete target filter, including field conditions.
        limits: Interactive budgets or None for an unlimited Processing calculation.

    Returns:
        Matching original feature IDs and the total number of target features.

    Raises:
        GeometryValidationError: If the native read fails or exceeds its budget.
    """
    try:
        matches, error = await run_bounded_process(
            _compare_originals, (target, boundaries, predicate, limits), limits.seconds if limits else None,
        )
    except ProcessDeadlineError as error:
        raise GeometryValidationError("The spatial comparison could not finish within the map read budget.") from error
    if error:
        raise GeometryValidationError(error)
    return matches


def _compare_originals(
    writer: ProcessResultWriter, target: IntersectionLayer, boundaries: dict[str, IntersectionLayer],
    predicate: VectorFilter, limits: VectorReadLimits | None,
) -> None:
    """Send the complete selection or its source error back to the supervising reader."""
    try:
        with _limit_memory(limits.memory_bytes if limits else None):
            matches = match_features(target, boundaries, predicate, limits=limits)
        writer.put((matches, None))
    except (GeometryValidationError, SelectionUnavailableError) as error:
        writer.put((None, str(error)))
    except MemoryError:
        writer.put((None, "The spatial comparison ran out of memory."))


def match_features(
    target: IntersectionLayer, boundaries: dict[str, IntersectionLayer], predicate: VectorFilter,
    drawing_properties: tuple[dict[str, str], ...] = (), *, limits: VectorReadLimits | None = VectorReadLimits(),
    required_area: BaseGeometry | None = None,
    on_area_match: Callable[[bool], None] | None = None,
) -> FeatureMatches:
    """Evaluate polygon and field conditions against original target features.

    A lasso is projected once into the target layer's coordinates. Its native
    bounds select GeoPackage index candidates for the exact polygon test.
    Independent spatial filter layers are compared in WGS84.

    Args:
        target: Original vector features or committed drawing polygons in browser order.
        boundaries: Current polygon views keyed by the condition's layer ID.
        predicate: Field and intersection conditions to evaluate together.
        drawing_properties: Name and note for each target drawing, in the same order.
        limits: Interactive read budgets or None for a retained calculation.
        required_area: Optional validated WGS84 area every selected feature must
            intersect, independently of Match all or Match any field conditions.
        on_area_match: When requested, report whether the area covers each whole
            match, including its boundary, before discarding the original geometry.

    Returns:
        Selected native IDs (zero-based positions for drawings) and a feature
        count. Indexed area reads use the native whole-layer count.

    Raises:
        GeometryValidationError: If original geometries cannot be compared or a read exceeds its budget.
        SelectionUnavailableError: If an authorized original cannot be read.
    """
    if predicate.lasso is not None:
        required_area = shape(predicate.lasso.model_dump())
    deadline = monotonic() + limits.seconds if limits else None
    indexes = {}
    try:
        for key, layer in boundaries.items():
            polygons = []
            with closing(iter_original_features(layer, limits, deadline)) as features:
                for _, _, geometry in features:
                    if geometry is None:
                        continue
                    if geometry.geom_type not in {"Polygon", "MultiPolygon"} or not geometry.is_valid:
                        raise GeometryValidationError("Choose a layer with valid polygon geometry.")
                    polygons.append(geometry)
            indexes[key] = STRtree(polygons)
        ids = set()
        with ExitStack() as sources:
            source_lasso = None
            feature_ids = None
            total = 0
            if required_area is not None and isinstance(
                target, ResolvedCatalogSelection
            ):
                dataset = sources.enter_context(_source_collection(target))
                source_lasso = _project_lasso(required_area, dataset.crs)
                if source_lasso is not None:
                    feature_ids = sources.enter_context(
                        _indexed_candidates(target, source_lasso)
                    )
                    if feature_ids is not None:
                        total = len(dataset)
                        # The index established that every feature is in the same world.
                        source_lasso = replace(source_lasso, domain=None)
            if predicate.featureIds is not None and isinstance(target, ResolvedCatalogSelection):
                feature_ids = tuple(dict.fromkeys(int(value) for value in predicate.featureIds))
                with _source_collection(target) as dataset:
                    total = len(dataset)
            features = sources.enter_context(
                closing(
                    iter_original_features(
                        target,
                        limits,
                        deadline,
                        feature_ids=feature_ids,
                        native_coordinates=source_lasso is not None,
                        read_geometry=required_area is not None or bool(indexes) or predicate.featureIds is None,
                    )
                )
            )
            for fid, properties, geometry in features:
                if feature_ids is None:
                    total += 1
                if required_area is not None:
                    if geometry is None:
                        continue
                    area, candidate = (
                        source_lasso.comparison_pair(geometry, required_area)
                        if source_lasso is not None
                        else (required_area, geometry)
                    )
                    if not area.intersects(candidate):
                        continue
                    if source_lasso is not None and indexes:
                        geometry = _transform_geometry(geometry, source_lasso.to_wgs84)
                spatial = {
                    key: geometry is not None
                    and index.query(geometry, predicate="intersects").size > 0
                    for key, index in indexes.items()
                }
                if matches_filter(
                    predicate,
                    drawing_properties[fid] if drawing_properties else properties,
                    spatial,
                ):
                    if required_area is not None and on_area_match is not None and fid not in ids:
                        on_area_match(area.covers(candidate))
                    ids.add(fid)
        return FeatureMatches(ids=ids, total=total)
    except (fiona.errors.TransformError, GEOSException) as error:
        raise GeometryValidationError("The layer geometries could not be compared.") from error


def _wgs84_coordinate_transform(source_wkt: str) -> "osr.CoordinateTransformation":
    """Create GDAL's layer-to-WGS84 operation in longitude/latitude order.

    Args:
        source_wkt: Coordinate system of the open original layer in WKT format.

    Returns:
        A reusable operation whose inverse projects a WGS84 lasso into the layer.

    Raises:
        fiona.errors.TransformError: GDAL cannot set up the coordinate transformation.
    """
    from fiona.env import get_gdal_config
    from osgeo import gdal, osr

    try:
        # Fiona enables inverse-projection checks when its dataset context is
        # active. Its bundled GDAL can have different thread-local options.
        inverse_check = get_gdal_config("CHECK_WITH_INVERT_PROJ", normalize=False)
        with (
            osr.ExceptionMgr(),
            gdal.config_option("CHECK_WITH_INVERT_PROJ", inverse_check),
        ):
            source = osr.SpatialReference(source_wkt)
            source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
            wgs84 = osr.SpatialReference()
            wgs84.ImportFromEPSG(4326)
            wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
            return osr.CoordinateTransformation(source, wgs84)
    except RuntimeError as error:
        raise fiona.errors.TransformError(
            "The layer's WGS84 coordinate transformation could not be created."
        ) from error


def _transform_geometry(
    geometry: BaseGeometry, transform: "ogr.GeomTransformer | None"
) -> BaseGeometry:
    """Project a normalized geometry without expanding its vertices into Python objects.

    Args:
        geometry: Points, lines or polygons in the operation's input coordinates.
        transform: GDAL geometry operation, or None to keep the input coordinates.

    Returns:
        The geometry in the requested coordinates.

    Raises:
        fiona.errors.TransformError: GDAL cannot project the geometry.
        GEOSException: The projected geometry cannot be decoded.
    """
    if transform is None:
        return geometry
    from osgeo import ogr

    try:
        projected = transform.Transform(ogr.CreateGeometryFromWkb(geometry.wkb))
    except RuntimeError as error:
        raise fiona.errors.TransformError(
            "The geometry could not be projected."
        ) from error
    if projected is None:
        raise fiona.errors.TransformError("The geometry could not be projected.")
    return native_spatial_geometry(projected)


def iter_original_features(
    layer: IntersectionLayer,
    limits: VectorReadLimits | None,
    deadline: float | None,
    *,
    feature_ids: Iterable[int] | None = None,
    read_geometry: bool = True,
    native_coordinates: bool = False,
    native_bbox: tuple[float, float, float, float] | None = None,
) -> Generator[tuple[int, Mapping[str, Any], BaseGeometry | None], None, None]:
    """Open the target's original point, line or polygon features with their IDs.

    Args:
        layer: Authorized original source or committed editor polygons.
        limits: Interactive feature and coordinate budgets, or None for unlimited work.
        deadline: Monotonic deadline shared with the polygon read, or None.
        feature_ids: Optional native IDs to read directly from a file. The
            layer's exact field and bound spatial filters still apply.
        read_geometry: Whether to decode and project original geometry. False
            reads attributes only, without requiring a CRS or coordinate budget.
        native_bbox: Optional native candidate envelope for a sequential spatial read.
        native_coordinates: Keep decoded coordinates in the file's CRS for
            a lasso already projected into that layer. The default returns WGS84.

    Yields:
        Selected native IDs, properties and optional requested geometry while the
        dataset remains open. JSON-subtype fields retain their decoded values;
        ordinary text remains text. Geometry is None when read_geometry is False.
        Rows contain Python values that remain valid after the dataset closes.

    Raises:
        GeometryValidationError: If requested geometry has no CRS, or the read
        exceeds its feature, elapsed-time, or applicable coordinate budget.
        fiona.errors.TransformError: GDAL cannot project an original geometry into WGS84.
        SelectionUnavailableError: If the dataset or a requested original feature cannot be read.
    """
    if not isinstance(layer, ResolvedCatalogSelection):
        for index, polygon in enumerate(layer):
            yield index, {}, shape(polygon.model_dump()) if read_geometry else None
        return
    from osgeo import ogr

    with open_native_vector_layer(
        layer,
        ignore_geometry=not read_geometry,
        where=layer.where if feature_ids is None else None,
        bbox=native_bbox,
    ) as original:
        crs = original.GetSpatialRef() if read_geometry else None
        if read_geometry and crs is None:
            raise GeometryValidationError(
                "The target layer has no coordinate reference system."
            )
        to_wgs84 = None
        if crs is not None and not native_coordinates:
            source_wkt = crs.ExportToWkt()
            if fiona.crs.CRS.from_wkt(source_wkt).to_epsg() != 4326:
                to_wgs84 = ogr.GeomTransformer(_wgs84_coordinate_transform(source_wkt))
        del crs
        fields = native_field_types(original)
        originals = (
            iter_native_features(original)
            if feature_ids is None
            else (get_native_feature(original, fid) for fid in feature_ids)
        )
        try:
            for count, feature in enumerate(originals, 1):
                if limits and count > limits.features:
                    raise GeometryValidationError(
                        "The intersection exceeded the interactive feature limit."
                    )
                if deadline is not None and monotonic() >= deadline:
                    raise GeometryValidationError(
                        "The intersection exceeded the interactive read time."
                    )
                if feature is None:
                    raise SelectionUnavailableError(
                        "A selected feature could not be read from its source."
                    )
                fid = feature.GetFID()
                if layer.matches is not None and fid not in layer.matches.ids:
                    continue
                properties = native_feature_properties(feature, fields)
                properties.update(
                    evaluate_calculated_fields(layer.calculated_fields, properties)
                )
                if layer.matches is None and not matches_filter(
                    layer.selection.filter, properties
                ):
                    continue
                native_geometry = feature.GetGeometryRef() if read_geometry else None
                geometry = (
                    native_spatial_geometry(native_geometry)
                    if native_geometry is not None
                    else None
                )
                del native_geometry
                if geometry is None or geometry.is_empty:
                    yield fid, properties, None
                    continue
                if (
                    limits
                    and get_num_coordinates(geometry) > limits.coordinates_per_feature
                ):
                    raise GeometryValidationError(
                        "A target feature exceeds the interactive coordinate limit."
                    )
                yield fid, properties, _transform_geometry(geometry, to_wgs84)
        finally:
            # GDAL's layer iterator also keeps its last yielded feature alive.
            native_geometry = None
            feature = None
            originals.close()

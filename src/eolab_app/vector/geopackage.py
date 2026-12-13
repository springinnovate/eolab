"""Copy one authorized native vector layer into a size-limited GeoPackage."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from eolab_app.catalog_selection import ResolvedCatalogSelection

if TYPE_CHECKING:
    from osgeo import gdal


class LayerTooLarge(ValueError):
    """The complete single-layer GeoPackage exceeds the caller's byte allowance."""


@contextmanager
def _check_copy_errors() -> Iterator[None]:
    """Catch native failures reported only when GDAL closes the spatial index.

    Yields:
        Control while the driver creates, fills and closes a GeoPackage.

    Raises:
        LayerTooLarge: SQLite ran out of pages while writing the file.
        RuntimeError: GDAL reported a failure without raising an exception.
    """
    from osgeo import gdal

    failed = full = False

    def record_error(severity: int, code: int, message: str) -> None:
        """Remember failures even when a later rollback overwrites the last error.

        Args:
            severity: GDAL severity, including warnings and failures.
            code: Native GDAL error number.
            message: Driver detail containing the SQLite error.
        """
        nonlocal failed, full
        if severity >= gdal.CE_Failure:
            failed = True
            full |= "disk is full" in message.lower()

    gdal.PushErrorHandler(record_error)
    try:
        yield
    finally:
        gdal.PopErrorHandler()
        if full:
            raise LayerTooLarge
    if failed:
        raise RuntimeError("The GeoPackage could not be completed.")


@contextmanager
def copy_vector_layer(
    resolved: ResolvedCatalogSelection, path: Path, limit: int
) -> Iterator[gdal.Dataset]:
    """Copy all original features and allow changes to the copy before closing it.

    Args:
        resolved: Authorized original layer. View predicates and calculations are ignored.
        path: New file in the caller's private staging directory.
        limit: Maximum on-disk bytes for the completed GeoPackage.

    Yields:
        The writable copy with native feature IDs, geometry, attributes and projection.

    Raises:
        LayerTooLarge: The complete file would exceed the byte allowance.
        RuntimeError: The driver could not read the source or write the new layer.
        OSError: The completed file size could not be read.
    """
    from osgeo import gdal, ogr

    if limit < 4096:
        raise LayerTooLarge
    with (
        gdal.ExceptionMgr(),
        ogr.ExceptionMgr(),
        _check_copy_errors(),
        gdal.config_options(
            {"OGR_SQLITE_JOURNAL": "OFF", "SQLITE_TMPDIR": str(path.parent)}
        ),
        gdal.OpenEx(
            str(resolved.path),
            gdal.OF_VECTOR | gdal.OF_READONLY,
            allowed_drivers=[resolved.driver],
        ) as source,
    ):
        name = resolved.selection.layerName
        layer = source.GetLayerByName(name)
        if layer is None:
            raise RuntimeError("The original vector layer is unavailable.")
        # Shapefiles have no named ID or geometry columns. Keep attributes
        # actually named fid or geom separate from the new system columns.
        fields = {field.GetName().lower() for field in layer.schema}
        fid = layer.GetFIDColumn() or "fid"
        geometry = layer.GetGeometryColumn() or "geom"
        while fid.lower() in fields:
            fid += "_"
        while geometry.lower() in fields:
            geometry += "_"
        options = gdal.VectorTranslateOptions(
            layers=[name],
            preserveFID=True,
            layerCreationOptions=[f"FID={fid}", f"GEOMETRY_NAME={geometry}"],
        )
        driver = gdal.GetDriverByName("GPKG")
        with driver.Create(str(path), 0, 0, 0, gdal.GDT_Unknown) as destination:
            destination.ExecuteSQL("PRAGMA temp_store=MEMORY")
            with destination.ExecuteSQL("PRAGMA page_size") as rows:
                pages = limit // rows.GetNextFeature().GetField(0)
            if pages < 1:
                raise LayerTooLarge
            with destination.ExecuteSQL(f"PRAGMA max_page_count={pages}") as rows:
                if rows.GetNextFeature().GetField(0) > pages:
                    raise LayerTooLarge
            if not gdal.VectorTranslate(destination, source, options=options):
                raise RuntimeError("The GeoPackage layer could not be copied.")
            yield destination
    if path.stat().st_size > limit:
        raise LayerTooLarge

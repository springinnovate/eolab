"""Admit polygon files as immutable, browser-owned GeoPackages on the upload volume.

One application process owns writes to this volume. Each upload is published by
renaming a directory containing its original file and metadata together. Pending
uploads and interrupted deletions are removed at application startup. Processing
retains hard links separately until its accepted calculations stop.
"""

import asyncio
from codecs import BOM_UTF8
from collections.abc import AsyncIterable, AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager, closing
from datetime import datetime, timezone
import hashlib
import logging
from pathlib import Path
import re
import sqlite3
from typing import Literal
from uuid import UUID, uuid4

import fiona
import ijson
from pydantic import BaseModel, ValidationError

from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    ProcessResultWriter,
    limit_child_address_space,
    run_bounded_process,
)
from eolab_app.upload_storage import (
    PendingUpload,
    UploadError,
    UploadRecord,
    UploadStorage,
    UploadWriter,
    finish_upload_disk_operation,
    read_stored_upload,
)
from eolab_app.vector_field_values import (
    INVENTORY_ADAPTER,
    VectorFieldValuePage,
    VectorFieldValueQuery,
    VectorFieldValuesUnavailable,
    page_field_values,
    read_field_value_inventory,
)
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots

LOGGER = logging.getLogger(__name__)
MAX_GEOJSON_DEPTH = 64
# SQLite normalizes CREATE VIRTUAL TABLE but keeps the identifier's quoting.
# Match the module immediately after that identifier, never text inside it.
_RTREE_TABLE = re.compile(
    r"""CREATE\s+VIRTUAL\s+TABLE\s+
        (?:"(?:[^"]|"")*" | '(?:[^']|'')*' | `(?:[^`]|``)*` | \[[^\]]+\] | \w+)
        \s+USING\s+rtree\s*\(""",
    re.VERBOSE | re.IGNORECASE | re.ASCII,
)


class VectorUploadError(Exception):
    """An upload admission, ownership or storage failure safe to return to a user."""

    def __init__(self, status: int, message: str) -> None:
        """Record the HTTP status and public explanation.

        Args:
            status: HTTP status representing this failure.
            message: Explanation without private paths or credentials.
        """
        super().__init__(message)
        self.status = status


class UploadLayer(BaseModel):
    """Metadata read once from the sole polygon layer of an admitted GeoPackage."""

    layer_name: str
    geometry_type: Literal["Polygon", "MultiPolygon"]
    crs_wkt: str
    fields: dict[str, str]


class VectorUpload(UploadLayer, UploadRecord):
    """Public upload record; its opaque ID never reveals a path or browser identity."""

    kind: Literal["vector"] = "vector"


def _require_geojson_document(path: Path) -> None:
    """Require one complete JSON object before GDAL interprets its polygons.

    Args:
        path: Private staged GeoJSON, read as a stream in the conversion child.

    Raises:
        VectorUploadError: For non-object, malformed or excessively nested JSON.
        OSError: If the staged file cannot be read.
    """
    try:
        with path.open("rb") as source:
            if source.peek(len(BOM_UTF8)).startswith(BOM_UTF8):
                source.read(len(BOM_UTF8))
            events = ijson.basic_parse(source, use_float=True)
            if next(events)[0] != "start_map":
                raise VectorUploadError(422, "Choose a file with one GeoJSON object.")
            depth = 1
            for event, _ in events:
                if event in ("start_map", "start_array"):
                    depth += 1
                    if depth > MAX_GEOJSON_DEPTH:
                        raise VectorUploadError(
                            422,
                            "This GeoJSON has too many nested objects or lists. "
                            "Simplify its fields and upload it again.",
                        )
                elif event in ("end_map", "end_array"):
                    depth -= 1
    except (ijson.JSONError, UnicodeDecodeError, OverflowError, StopIteration) as error:
        raise VectorUploadError(
            422, "Choose a file containing one complete GeoJSON document."
        ) from error


def convert_geojson(
    result: ProcessResultWriter, pending: PendingUpload, limit: int
) -> None:
    """Validate one GeoJSON document and convert its polygons to a GeoPackage.

    Args:
        result: Pipe receiving updated staging metadata or a (status, message)
            failure. No failure publishes either file.
        pending: Streamed, unpublished GeoJSON in upload-owned staging storage.
        limit: Maximum bytes allowed in the converted GeoPackage. Shared storage
            also checks owner and global quotas before publication.
    """
    from osgeo import gdal, ogr

    converted = pending.directory / "converted.gpkg"
    try:
        limit_child_address_space(2 * 1024**3)
        _require_geojson_document(pending.source_path)
        with (
            gdal.ExceptionMgr(),
            ogr.ExceptionMgr(),
            gdal.config_options(
                {"OGR_SQLITE_JOURNAL": "OFF", "SQLITE_TMPDIR": str(pending.directory)}
            ),
            gdal.OpenEx(
                str(pending.source_path),
                gdal.OF_VECTOR | gdal.OF_READONLY,
                allowed_drivers=["GeoJSON"],
            ) as source,
        ):
            layer = source.GetLayer(0)
            count = 0
            has_elevation = False
            for feature in layer:
                geometry = feature.GetGeometryRef()
                if (
                    geometry is None
                    or geometry.IsEmpty()
                    or ogr.GT_Flatten(geometry.GetGeometryType())
                    not in {ogr.wkbPolygon, ogr.wkbMultiPolygon}
                ):
                    raise VectorUploadError(
                        422,
                        "GeoJSON must contain only polygons or multipolygons with geometry.",
                    )
                count += 1
                has_elevation = has_elevation or geometry.Is3D()
            if not count:
                raise VectorUploadError(422, "The GeoJSON file contains no polygons.")
            layer.ResetReading()
            fields = {field.GetName().lower() for field in layer.schema}
            fid, geometry_column = "fid", "geom"
            while fid in fields:
                fid += "_"
            while geometry_column in fields:
                geometry_column += "_"
            options = gdal.VectorTranslateOptions(
                options=["-unsetFid"],
                layerName="polygons",
                geometryType="MULTIPOLYGONZ" if has_elevation else "MULTIPOLYGON",
                layerCreationOptions=[f"FID={fid}", f"GEOMETRY_NAME={geometry_column}"],
            )
            with gdal.GetDriverByName("GPKG").Create(
                str(converted), 0, 0, 0, gdal.GDT_Unknown
            ) as destination:
                destination.ExecuteSQL("PRAGMA temp_store=MEMORY")
                with destination.ExecuteSQL("PRAGMA page_size") as rows:
                    pages = limit // rows.GetNextFeature().GetField(0)
                if pages < 1:
                    raise VectorUploadError(
                        413, "The converted GeoJSON exceeds the upload file limit."
                    )
                with destination.ExecuteSQL(f"PRAGMA max_page_count={pages}") as rows:
                    if rows.GetNextFeature().GetField(0) > pages:
                        raise VectorUploadError(
                            413, "The converted GeoJSON exceeds the upload file limit."
                        )
                if not gdal.VectorTranslate(destination, source, options=options):
                    raise VectorUploadError(
                        422, "The GeoJSON could not be converted to a polygon layer."
                    )
        converted.replace(pending.source_path)
        with pending.source_path.open("rb") as stored:
            pending.size_bytes = pending.source_path.stat().st_size
            pending.sha256 = hashlib.file_digest(stored, "sha256").hexdigest()
        result.put(pending)
    except VectorUploadError as error:
        result.put((error.status, str(error)))
    except MemoryError:
        result.put((422, "Choose a smaller GeoJSON file or simplify its polygons."))
    except (RuntimeError, ValueError, OSError) as error:
        if "disk is full" in str(error).lower():
            result.put((413, "The converted GeoJSON exceeds the upload file limit."))
        else:
            result.put((422, "The file could not be read as polygon GeoJSON."))


def _validate_geopackage_database(path: Path, size_bytes: int) -> None:
    """Check an uploaded database before exposing its schema to GIS readers.

    Views and generated columns can evaluate expressions during a read. Only
    R-tree spatial indexes may use virtual tables. Ordinary index maintenance
    triggers are inert on the read-only connection.

    Args:
        path: Closed GeoPackage in private staging.
        size_bytes: Bytes received from the browser, including any trailing data.

    Raises:
        VectorUploadError: If the file contains extra data or unsupported schema.
        sqlite3.Error: If SQLite cannot read the database.
    """
    with closing(
        sqlite3.connect(f"{path.as_uri()}?mode=ro&immutable=1", uri=True)
    ) as db:
        db.setconfig(sqlite3.SQLITE_DBCONFIG_DEFENSIVE, True)
        db.setconfig(sqlite3.SQLITE_DBCONFIG_TRUSTED_SCHEMA, False)
        page_size = db.execute("PRAGMA page_size").fetchone()[0]
        page_count = db.execute("PRAGMA page_count").fetchone()[0]
        if page_size * page_count != size_bytes:
            raise VectorUploadError(
                422,
                "The GeoPackage size is incorrect. Export the layer and upload it again.",
            )
        for _, name, kind, *_ in db.execute("PRAGMA main.table_list"):
            if kind == "view":
                raise VectorUploadError(
                    422,
                    "This GeoPackage contains a view. Export the polygons as a new layer.",
                )
            if kind == "virtual":
                (definition,) = db.execute(
                    "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?",
                    (name,),
                ).fetchone()
                if not _RTREE_TABLE.match(definition):
                    raise VectorUploadError(
                        422,
                        "This GeoPackage contains an unsupported virtual table. "
                        "Export just the polygon layer and upload it again.",
                    )
            if (
                kind == "table"
                and db.execute(
                    "SELECT 1 FROM pragma_table_xinfo(?, 'main') WHERE hidden IN (2, 3) LIMIT 1",
                    (name,),
                ).fetchone()
            ):
                raise VectorUploadError(
                    422,
                    "This GeoPackage contains calculated fields. "
                    "Save the field values in a new layer and upload it again.",
                )
        if db.execute("PRAGMA quick_check(1)").fetchone() != ("ok",):
            raise VectorUploadError(
                422, "The GeoPackage is damaged. Export the layer and upload it again."
            )


def inspect_geopackage(
    result: ProcessResultWriter, path: Path, uploaded_size: int | None
) -> None:
    """Check uploaded SQLite content and return polygon metadata and field choices.

    Args:
        result: Pipe receiving a pair of layer metadata and serialized string
            inventory, or a safe admission error string.
        path: Server-created staging file, never a client-supplied path. Its
            inventory retains up to 255 choices per field; the source is never
            rewritten. The upload owner budgets metadata before publication.
        uploaded_size: Original GeoPackage byte count, or None when EOLab wrote
            the database during GeoJSON conversion or a polygon edit.
    """

    try:
        limit_child_address_space(2 * 1024**3)
        if uploaded_size is not None:
            _validate_geopackage_database(path, uploaded_size)
        with fiona.open(path, enabled_drivers=["GPKG"]) as dataset:
            if len(fiona.listlayers(path)) != 1:
                raise VectorUploadError(
                    422, "Upload a GeoPackage with exactly one layer."
                )
            geometry = str(dataset.schema["geometry"]).removeprefix("3D ")
            if geometry not in {"Polygon", "MultiPolygon"}:
                raise VectorUploadError(
                    422, "The GeoPackage layer must contain polygons or multipolygons."
                )
            if not dataset.crs:
                raise VectorUploadError(
                    422, "The GeoPackage layer needs a coordinate reference system."
                )
            metadata = UploadLayer(
                layer_name=dataset.name,
                geometry_type=geometry,
                crs_wkt=dataset.crs.to_wkt(),
                fields=dict(dataset.schema["properties"]),
            )
        inventory = read_field_value_inventory(
            str(path), metadata.layer_name, metadata.fields
        )
        serialized_inventory = INVENTORY_ADAPTER.dump_json(inventory)
    except VectorUploadError as error:
        result.put(str(error))
    except MemoryError:
        result.put("Choose a smaller GeoPackage or simplify its polygons.")
    except (fiona.errors.FionaError, sqlite3.Error, RuntimeError, ValueError, OSError):
        result.put("The file could not be read as a GeoPackage.")
    else:
        result.put((metadata, serialized_inventory))


class VectorUploadStore:
    """Own upload admission, private metadata and removal on a persistent volume."""

    def __init__(
        self, root: Path, max_bytes: int | None, *, storage: UploadStorage | None = None
    ) -> None:
        """Configure storage without touching the filesystem.

        Args:
            root: Absolute upload directory validated by application settings.
            max_bytes: Optional stricter GeoPackage byte cap. Shared upload
                budgets always apply, including when this value is None.
            storage: Shared upload lifecycle composed once for all format adapters.
                Standalone callers use the same default budgets on this root.
        """
        self.root = root
        self.max_bytes = max_bytes
        self.storage = storage if storage is not None else UploadStorage(root)

    def initialize(self) -> None:
        """Remove interrupted writes before this application's routes begin serving.

        The deployment has one API writer. Published uploads are never inspected
        or modified here; their original files remain immutable across restarts.

        Raises:
            OSError: If the upload volume cannot be created or cleaned.
        """

        try:
            self.storage.initialize()
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error

    @asynccontextmanager
    async def stage(
        self, owner: str, chunks: AsyncIterable[bytes] | UploadWriter
    ) -> AsyncIterator[PendingUpload]:
        """Finish writing a private polygon file before scheduling native inspection.

        Args:
            owner: Browser identity established by the upload boundary.
            chunks: Incoming bytes or the writer producing a geometry revision.

        Yields:
            Closed original under the upload storage quota, ready for inspection.
            The staging directory is cleaned when the caller finishes or disconnects.

        Raises:
            VectorUploadError: If staging or publication exceeds a quota or storage fails.
        """
        try:
            async with self.storage.stage(
                owner, "vector", chunks, max_bytes=self.max_bytes
            ) as pending:
                yield pending
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error
        except OSError as error:
            LOGGER.exception("Could not store vector upload")
            raise VectorUploadError(
                503, "Upload storage is unavailable. Try again shortly."
            ) from error

    async def create(
        self,
        owner: str,
        name: str,
        chunks: AsyncIterable[bytes] | UploadWriter,
        *,
        slots: RequestSlots,
        identifier: UUID | None = None,
        source_format: Literal["geopackage", "geojson"] = "geopackage",
    ) -> VectorUpload:
        """Admit a polygon file or generate a revision and publish its immutable GeoPackage.

        Args:
            owner: Hash produced by the browser identity boundary.
            name: Display name validated by the upload HTTP boundary.
            chunks: Incoming body chunks or a writer for a new file within the
                upload budget. The complete file is never buffered.
            slots: Shared worker capacity. A native revision writer keeps its claim
                through output inspection. Incoming byte streams claim after staging.
            identifier: Optional server-assigned ID for a retriable admission.
            source_format: Format of incoming browser bytes. GeoJSON requires
                conversion. The server's edit writer produces a GeoPackage directly.

        Returns:
            Published metadata whose size describes the stored GeoPackage.

        Raises:
            VectorUploadError: For oversized or invalid files, unavailable storage
                or a scheduler failure.
            asyncio.CancelledError: After any native child and staging cleanup stop.
        """
        if not callable(chunks):
            async with self.stage(owner, chunks) as pending:
                return await self.inspect_and_publish(
                    pending,
                    name,
                    slots,
                    identifier=identifier,
                    source_format=source_format,
                )

        try:
            async with AsyncExitStack() as worker:

                async def write_revision(path: Path, limit: int) -> None:
                    """Claim a worker after storage has admitted the revision, then write it.

                    Args:
                        path: New file path in private staging.
                        limit: Bytes still available to this upload.
                    """
                    await worker.enter_async_context(
                        slots.acquire("vector.polygon-edit-write.v1", None)
                    )
                    await chunks(path, limit)

                async with self.stage(owner, write_revision) as pending:
                    pending, metadata, inventory = await self._inspect_staged(
                        pending, "revision"
                    )
                    await worker.aclose()
                    return await self._publish_inspected_upload(
                        pending, name, identifier, metadata, inventory
                    )
        except RequestSchedulerUnavailable as error:
            raise VectorUploadError(
                503, "The job scheduler is unavailable. Try again shortly."
            ) from error

    async def inspect_and_publish(
        self,
        pending: PendingUpload,
        name: str,
        slots: RequestSlots,
        *,
        identifier: UUID | None = None,
        source_format: Literal["geopackage", "geojson"] = "geopackage",
    ) -> VectorUpload:
        """Screen incoming polygons before scheduling their inspection and publication.

        Args:
            pending: Closed original inside the caller's live stage() context.
            name: Validated display name.
            slots: Interactive worker capacity held until both native stages exit.
            identifier: Optional upload ID used to retry a saved revision.
            source_format: Original format. GeoJSON is converted to a GeoPackage.

        Returns:
            The private record for the published GeoPackage and its field inventory.

        Raises:
            VectorUploadError: If the header is invalid, scheduling fails or native
                conversion or inspection fails or exceeds its 60-second deadline.
            OSError: If reading the staged header or writing the upload fails.
            UploadError: If publication exceeds a storage quota.
            asyncio.CancelledError: After any active native child or publication stops.
        """
        header = await finish_upload_disk_operation(lambda: pending.read_header(72))
        if source_format == "geopackage":
            # GeoPackage's SQLite application ID occupies bytes 68 through 71.
            if not header.startswith(b"SQLite format 3\x00") or header[68:72] not in {
                b"GPKG",
                b"GP10",
                b"GP11",
            }:
                raise VectorUploadError(
                    422, "Choose a GeoPackage file containing one polygon layer."
                )
        else:
            # A longer run of whitespace can precede the object in a valid file.
            prefix = header.removeprefix(BOM_UTF8).lstrip(b" \t\r\n")
            only_whitespace_so_far = not prefix and len(header) < pending.size_bytes
            if not only_whitespace_so_far and not prefix.startswith(b"{"):
                raise VectorUploadError(422, "Choose a file with one GeoJSON object.")
        try:
            async with slots.acquire("vector.upload-inspection.v1", None):
                pending, metadata, inventory = await self._inspect_staged(
                    pending, source_format
                )
        except RequestSchedulerUnavailable as error:
            raise VectorUploadError(
                503, "The job scheduler is unavailable. Try again shortly."
            ) from error
        return await self._publish_inspected_upload(
            pending, name, identifier, metadata, inventory
        )

    async def _inspect_staged(
        self,
        pending: PendingUpload,
        source_format: Literal["geopackage", "geojson", "revision"],
    ) -> tuple[PendingUpload, UploadLayer, bytes]:
        """Prepare the staged GeoPackage and read its fields in the caller's worker slot.

        Args:
            pending: Closed file inside an active private upload stage.
            source_format: Browser file format or a server-written polygon revision.

        Returns:
            The final staged file, its layer metadata and encoded field values.

        Raises:
            VectorUploadError: If conversion or inspection fails or exceeds its deadline.
            asyncio.CancelledError: After the active native child exits.
        """
        try:
            if source_format == "geojson":
                file_limit = self.storage.max_bytes
                if self.max_bytes is not None:
                    file_limit = min(file_limit, self.max_bytes)
                converted = await run_bounded_process(
                    convert_geojson, (pending, file_limit), 60
                )
                if isinstance(converted, tuple):
                    raise VectorUploadError(*converted)
                pending = converted
            uploaded_size = (
                pending.size_bytes if source_format == "geopackage" else None
            )
            inspected = await run_bounded_process(
                inspect_geopackage, (pending.source_path, uploaded_size), 60
            )
            if isinstance(inspected, str):
                raise VectorUploadError(422, inspected)
        except ProcessDeadlineError as error:
            raise VectorUploadError(
                422, "The polygon file could not be prepared within 60 seconds."
            ) from error
        metadata, inventory = inspected
        return pending, metadata, inventory

    async def _publish_inspected_upload(
        self,
        pending: PendingUpload,
        name: str,
        identifier: UUID | None,
        metadata: UploadLayer,
        inventory: bytes,
    ) -> VectorUpload:
        """Publish an inspected GeoPackage together with its prepared field choices.

        Args:
            pending: Final staged file protected by upload storage admission.
            name: Validated display name.
            identifier: Stable ID for a saved revision, or None to generate a new ID.
            metadata: Layer schema read from the file.
            inventory: Encoded choices for the file's string fields.

        Returns:
            Published metadata that the browser can reopen with its upload identity.

        Raises:
            UploadError: If the file exceeds a quota or publication fails.
            OSError: If the staged files cannot be published on disk.
        """
        upload = VectorUpload(
            **metadata.model_dump(),
            id=identifier if identifier is not None else uuid4(),
            name=name,
            size_bytes=pending.size_bytes,
            created_at=datetime.now(timezone.utc),
        )
        await finish_upload_disk_operation(
            lambda: self.storage.publish(pending, upload, {"values.json": inventory})
        )
        return upload

    def list_uploads(self, owner: str) -> list[VectorUpload]:
        """List this browser's published records without reopening their datasets.

        Args:
            owner: Hash produced by the browser identity boundary.

        Returns:
            Upload metadata, newest first; another browser's uploads are excluded.

        Raises:
            VectorUploadError: If persisted metadata or storage cannot be read.
        """
        try:
            uploads = []
            try:
                directories = list((self.root / owner).iterdir())
            except FileNotFoundError:
                return []
            for directory in directories:
                if directory.name.startswith("."):
                    continue
                try:
                    record = read_stored_upload(
                        (directory / "metadata.json").read_bytes()
                    )
                    if (
                        isinstance(record, UploadRecord)
                        and record.kind == "vector"
                        and record.expires_at > datetime.now(timezone.utc)
                    ):
                        uploads.append(self.get_upload_source(owner, record.id)[0])
                except FileNotFoundError:
                    # A concurrent deletion has withdrawn this published directory.
                    continue
            return sorted(uploads, key=lambda upload: upload.created_at, reverse=True)
        except (OSError, ValidationError) as error:
            LOGGER.exception("Could not list vector uploads")
            raise VectorUploadError(
                503, "Upload storage could not be read. Try again shortly."
            ) from error

    def get_upload_source(
        self, owner: str, identifier: UUID
    ) -> tuple[VectorUpload, Path]:
        """Return this browser's upload metadata and original GeoPackage path.

        The vector source resolver calls this to locate a file for its readers.
        The metadata and source paths must stay inside the requested upload's
        directory. The GeoPackage is immutable and is not reopened or rescanned.
        Returning its path does not prevent deletion; a later read can fail if
        the browser owner deletes the upload in the meantime.

        Args:
            owner: Hash produced by the browser identity boundary.
            identifier: Opaque upload ID validated by the HTTP boundary.

        Returns:
            Stored metadata and the original GeoPackage path on the server.

        Raises:
            VectorUploadError: If the upload is unavailable to this browser,
                either file is missing or outside its directory, or the stored
                metadata cannot be read.
        """
        try:
            _record, source_path = self.storage.get_upload_source(
                owner, identifier, "vector"
            )
            metadata_path = source_path.parent / "metadata.json"
            metadata = VectorUpload.model_validate_json(
                metadata_path.read_text(encoding="utf-8")
            )
            return metadata, source_path
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error
        except FileNotFoundError as error:
            raise VectorUploadError(
                404, "This upload is not available to this browser."
            ) from error
        except (OSError, ValidationError) as error:
            LOGGER.exception("Could not read vector upload metadata or locate its file")
            raise VectorUploadError(
                503, "Upload storage could not be read. Try again shortly."
            ) from error

    def get_field_values(
        self, owner: str, identifier: UUID, query: VectorFieldValueQuery
    ) -> VectorFieldValuePage:
        """Return a page of this browser's prepared upload field values.

        Args:
            owner: Hash supplied by the validated browser identity boundary.
            identifier: Opaque upload ID.
            query: Field, substring search and matching-value page bounds.

        Returns:
            Exact strings from stored metadata, without reopening the GeoPackage.

        Raises:
            VectorUploadError: If ownership/storage fails, the inventory is
                missing, or the field is not a prepared string field.
        """
        _metadata, source_path = self.get_upload_source(owner, identifier)
        try:
            values_path = (source_path.parent / "values.json").resolve(strict=True)
            if values_path.parent != source_path.parent:
                raise VectorUploadError(
                    404, "This upload is not available to this browser."
                )
            inventory = INVENTORY_ADAPTER.validate_json(values_path.read_bytes())
            return page_field_values(inventory, query)
        except FileNotFoundError as error:
            raise VectorUploadError(
                409, "Values were not prepared for this upload. Upload the file again."
            ) from error
        except VectorFieldValuesUnavailable as error:
            raise VectorUploadError(422, str(error)) from error
        except (OSError, ValidationError) as error:
            raise VectorUploadError(
                503, "Upload field values could not be read."
            ) from error

    def prepare_source_read(self, source_path: Path) -> None:
        """Allow the map server and Jobs worker to read an authorized upload.

        Args:
            source_path: Exact original path returned by get_upload_source. The
                caller has already checked ownership and path confinement.

        Raises:
            VectorUploadError: If filesystem permissions cannot be set. Readers
                mount this volume read-only; staging directories stay private.
        """
        try:
            for directory in (self.root, source_path.parent.parent, source_path.parent):
                directory.chmod(0o755)
            source_path.chmod(0o644)
            (source_path.parent / "metadata.json").chmod(0o644)
        except OSError as error:
            raise VectorUploadError(
                503, "The uploaded file could not be made readable by the server."
            ) from error

    def retain_source(self, source_path: Path) -> str:
        """Keep an authorized GeoPackage available after its upload is deleted.

        Creates a hard link on the upload volume without copying or inspecting
        the immutable file. Processing serializes this operation and admission
        with retained-file cleanup.

        Args:
            source_path: Original file returned by the authorized source resolver.

        Returns:
            Opaque server-only token identifying the retained file.

        Raises:
            VectorUploadError: If deletion wins before the link is made, or the
                retained file cannot be created or made readable by the worker.
        """
        try:
            return self.storage.retain_source(source_path)
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error

    def get_retained_source(self, token: str) -> Path:
        """Locate a GeoPackage retained for an accepted Processing calculation.

        Args:
            token: Server-only token recorded with the accepted job.

        Returns:
            Existing source path confined to retained upload storage.

        Raises:
            VectorUploadError: If the file is missing, outside retained storage,
                or its path cannot be read.
        """
        try:
            return self.storage.get_retained_source(token)
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error

    def remove_unretained_sources(self, active: set[str]) -> None:
        """Remove upload links no unfinished calculation needs.

        Processing calls this while holding its admission lock, after reading
        the authoritative active tokens from job storage. That also removes
        links left by interrupted or rejected admission.

        Args:
            active: Tokens used by queued, running or cancelling jobs.

        Raises:
            VectorUploadError: If retained storage cannot be accessed or cleaned.
        """
        try:
            self.storage.remove_unretained_sources(active)
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error

    def delete(self, owner: str, identifier: UUID) -> None:
        """Withdraw and delete one browser-owned upload and its original file.

        Args:
            owner: Hash produced by the browser identity boundary.
            identifier: Opaque upload ID validated by the HTTP boundary.

        Raises:
            VectorUploadError: If this browser has no such upload or deletion fails.
        """
        try:
            self.storage.delete(owner, identifier)
        except UploadError as error:
            raise VectorUploadError(error.status, str(error)) from error

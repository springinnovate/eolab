"""Supply owned immutable run files to the ordinary vector services."""

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, replace
import math
from pathlib import Path
import re
from typing import TypeVar
from weakref import WeakValueDictionary

import fiona
from rasterio.warp import transform_bounds
from rasterio.errors import RasterioError

from eolab_app.execution.request_workers import run_worker_read
from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    ProcessResultWriter,
    run_bounded_process,
)
from eolab_app.catalog_selection import (
    ArtifactVectorSelection,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
)
from eolab_app.source_files import (
    LeasedSourceFile,
    LeasedSourceFiles,
    SourceFileError,
    finish_source_task,
)
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots
from eolab_app.vector.models import ResolvedVectorSource, VectorLayer
from eolab_app.vector_field_values import (
    FieldValueInventory,
    read_field_value_inventory,
)


def parse_artifact_vector_name(layer_name: str) -> tuple[str, str] | None:
    """Read run and file IDs from an ordinary generated-vector publication name.

    Args:
        layer_name: Qualified WMS name or unqualified GeoServer datastore name.

    Returns:
        Opaque run and artifact IDs, or None for another publication namespace.
    """
    match = re.fullmatch(
        r"(?:eolab:)?vector_result_([a-f0-9]{32})_([a-f0-9]{32})", layer_name
    )
    return (match[1], match[2]) if match else None


@dataclass(frozen=True)
class ArtifactVectorLayer:
    """Original vector metadata and prepared text choices for one immutable result.

    Attributes:
        layer: Authorized file and metadata used by ordinary vector services.
        field_values: Prepared string suggestions, independent of map publication.
    """

    layer: VectorLayer
    field_values: FieldValueInventory


def read_artifact_vector_metadata(writer: ProcessResultWriter, path: Path) -> None:
    """Inspect a single-layer result GeoPackage and prepare ordinary field choices.

    Args:
        writer: Native-process channel receiving metadata or a readable error.
        path: Confined immutable file held by the source owner's read lease.
    """
    try:
        names = fiona.listlayers(path)
        if len(names) != 1:
            raise ValueError("Choose a result containing one vector layer.")
        layer_name = names[0]
        with fiona.open(path, layer=layer_name, enabled_drivers=["GPKG"]) as source:
            geometry = source.schema["geometry"]
            kinds = {
                "Point": "point",
                "MultiPoint": "point",
                "LineString": "line",
                "MultiLineString": "line",
                "Polygon": "polygon",
                "MultiPolygon": "polygon",
            }
            kind = kinds.get(geometry.removeprefix("3D "))
            if kind is None or not source.crs:
                raise ValueError(
                    "This result has no supported map geometry or projection."
                )
            fields = dict(source.schema["properties"])
            count = len(source)
            bounds = transform_bounds(source.crs_wkt, "EPSG:4326", *source.bounds)
            if not count or not all(math.isfinite(value) for value in bounds):
                raise ValueError("This result contains no features with a map extent.")
        inventory = read_field_value_inventory(str(path), layer_name, fields)
        writer.put((layer_name, fields, count, bounds, kind, inventory))
    except (OSError, ValueError, RuntimeError, RasterioError, fiona.errors.FionaError):
        writer.put("This vector result could not be opened for display.")


Metadata = TypeVar("Metadata")
FileReference = tuple[str, str]


class ArtifactVectorSourceResolver:
    """Authorize run vectors and cache the map metadata or native schema their readers need."""

    def __init__(self, files: LeasedSourceFiles, slots: RequestSlots) -> None:
        """Keep immutable metadata for the lifetime of an authorized result file.

        Args:
            files: The source owner's authorization and renewable read leases.
            slots: Worker capacity shared with Jobs and other native app reads.
        """
        self.files = files
        self._slots = slots
        self._layers: dict[FileReference, dict[str | None, ArtifactVectorLayer]] = {}
        self._schemas: dict[FileReference, dict[str | None, dict[str, str]]] = {}
        self._reads: WeakValueDictionary[tuple[str, str, str | None], asyncio.Lock] = (
            WeakValueDictionary()
        )

    @asynccontextmanager
    async def _open_metadata(
        self,
        owner: str,
        reference: FileReference,
        layer: str | None,
        cache: dict[FileReference, dict[str | None, Metadata]],
        operation: str,
        read: Callable[[Path], Awaitable[Metadata]],
        format_error: SourceFileError | SelectionUnavailableError,
    ) -> AsyncIterator[tuple[LeasedSourceFile, Metadata]]:
        """Keep the file leased for the consumer and claim a worker only for a native miss.

        Args:
            owner: Server-derived browser identity.
            reference: Opaque run and immutable file IDs.
            layer: Exact native layer for a schema, or None for whole-file map metadata.
            cache: Immutable values for this kind of metadata.
            operation: Installed scheduling name for this kind of native read.
            read: Read metadata from the original file and join native work before exit.
            format_error: The caller's existing error for a non-GeoPackage result.

        Yields:
            A retained original and its metadata after any native worker has been released.

        Raises:
            SourceFileError: If authorization, lease renewal or shared admission fails.
            SelectionUnavailableError: If a selection names an unsupported source.
            asyncio.CancelledError: After native work stops and retention is released.
        """
        async with AsyncExitStack() as lease:
            file_read = self.files.open(owner, *reference)
            source = None
            metadata = cache.get(reference, {}).get(layer)
            if metadata is None:
                original = await self.files.resolve(owner, *reference)
                if original.media_type != "application/geopackage+sqlite3":
                    raise format_error
                lock = self._reads.setdefault((*reference, layer), asyncio.Lock())
                async with lock:
                    metadata = cache.get(reference, {}).get(layer)
                    if metadata is None:
                        try:
                            async with self._slots.acquire(operation, None):
                                source = await lease.enter_async_context(file_read)
                                # A map inspection can supply the requested schema while queued.
                                metadata = cache.get(reference, {}).get(layer)
                                if metadata is None:
                                    metadata = await read(source.path)
                        except RequestSchedulerUnavailable as error:
                            raise SourceFileError(
                                "The job scheduler is unavailable. Try again shortly.",
                                502,
                            ) from error
                        cache.setdefault(reference, {})[layer] = metadata
            if source is None:
                source = await lease.enter_async_context(file_read)
                if source.media_type != "application/geopackage+sqlite3":
                    raise format_error
            yield source, metadata

    @asynccontextmanager
    async def open_layer(
        self, owner: str, job_id: str, artifact_id: str
    ) -> AsyncIterator[ArtifactVectorLayer]:
        """Keep the owned result available for map metadata, field choices and display.

        Args:
            owner: Server-derived browser identity.
            job_id: Opaque run ID.
            artifact_id: Opaque immutable file ID within that run.

        Yields:
            The authorized layer and field choices, rechecking access on delivery.

        Raises:
            SourceFileError: If ownership, expiry, format, scheduler or native inspection fails.
            asyncio.CancelledError: After native work stops and the lease is released.
        """

        async def read_layer(path: Path) -> ArtifactVectorLayer:
            """Describe this immutable result for map and field operations.

            Args:
                path: Original GeoPackage under its owner's renewable lease.

            Returns:
                Map geometry, field inventory and original source identity.

            Raises:
                SourceFileError: If the map inspection times out or the file cannot be displayed.
            """
            try:
                result = await run_bounded_process(
                    read_artifact_vector_metadata, (path,), 60
                )
            except ProcessDeadlineError as error:
                raise SourceFileError(
                    "This vector result's map metadata took too long to read.", 422
                ) from error
            if isinstance(result, str):
                raise SourceFileError(result, 422)
            name, fields, count, bounds, kind, inventory = result
            return ArtifactVectorLayer(
                VectorLayer(
                    resource_name=f"vector_result_{job_id}_{artifact_id}",
                    source=ResolvedVectorSource(
                        source_kind="mounted",
                        source_format="geopackage",
                        source_path=path,
                        asset_key="data",
                        layer_name=name,
                    ),
                    fields=fields,
                    feature_count=count,
                    bbox=bounds,
                    geometry_kind=kind,
                ),
                inventory,
            )

        reference = (job_id, artifact_id)
        async with self._open_metadata(
            owner,
            reference,
            None,
            self._layers,
            "vector.result-layer-metadata.v1",
            read_layer,
            SourceFileError("This result is not a supported vector file.", 422),
        ) as (_, metadata):
            self._schemas.setdefault(reference, {})[
                metadata.layer.source.layer_name
            ] = metadata.layer.fields
            yield metadata

    @asynccontextmanager
    async def open_selection(
        self, owner: str, selection: ArtifactVectorSelection
    ) -> AsyncIterator[ResolvedCatalogSelection]:
        """Bind this browser's selection to its original layer and keep the file retained.

        Args:
            owner: Server-derived browser identity with access to the result.
            selection: Result, native layer, calculated fields and filter requested.

        Yields:
            The original with this request's validated predicate and active read lease.

        Raises:
            SourceFileError: If ownership, expiry, lease renewal or shared admission fails.
            SelectionUnavailableError: If the layer or requested attribute programs are invalid.
            asyncio.CancelledError: After any native schema reader exits.
        """
        from eolab_app.bounded_vector import (
            bind_vector_file_selection,
            read_vector_file_fields,
        )

        async def read_schema(path: Path) -> dict[str, str]:
            """Read only the named layer's field types while the original file is retained.

            Args:
                path: Authorized immutable GeoPackage.

            Returns:
                Original field names and types, independent of map eligibility.

            Raises:
                SelectionUnavailableError: If the native layer cannot be read.
                asyncio.CancelledError: After the native schema read exits.
            """
            native = asyncio.create_task(
                run_worker_read(read_vector_file_fields, path, selection.layerName)
            )
            try:
                return await asyncio.shield(native)
            finally:
                await finish_source_task(native)

        async with self._open_metadata(
            owner,
            (selection.jobId, selection.artifactId),
            selection.layerName,
            self._schemas,
            "vector.result-selection-schema.v1",
            read_schema,
            SelectionUnavailableError("Choose a vector GeoPackage result."),
        ) as (source, fields):
            yield replace(
                bind_vector_file_selection(source.path, selection, fields),
                read_lease=source.lease_id,
            )

    def forget_metadata(self, job_id: str, artifact_id: str) -> None:
        """Release map metadata and every native layer schema after its source expires.

        Args:
            job_id: Expired or deleted run ID.
            artifact_id: File ID whose cached metadata is being removed.
        """
        self._layers.pop((job_id, artifact_id), None)
        self._schemas.pop((job_id, artifact_id), None)

    def list_cached_references(self) -> tuple[FileReference, ...]:
        """Return cached identities for expiry cleanup, including unpublished results.

        Returns:
            Immutable run/file ID pairs without file paths or ownership credentials.
        """
        return tuple(dict.fromkeys((*self._layers, *self._schemas)))

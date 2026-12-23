"""Resolve catalog and private raster references for the same original-data readers."""

import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
import hashlib
import json
import math
import sys
from typing import Any

import rasterio
from pyproj import CRS, Transformer
from pyproj.exceptions import ProjError

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from eolab_app.catalog.raster_pins import RasterPinCatalog
from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    run_bounded_process,
)
from eolab_app.raster.geographic_bounds import transform_bounds_to_wgs84
from eolab_app.raster.errors import (
    RasterAssetError,
    RasterConflictError,
    RasterUpstreamError,
)
from eolab_app.raster.models import CatalogRasterRequest
from eolab_app.raster.ports import RasterSourceAuthorizer
from eolab_app.raster.source_contract import (
    require_pixel_source_structure,
    require_bounded_source_structure,
    require_raster_analysis_georeferencing,
    require_signed_raster_dependencies,
)
from eolab_app.raster.source_models import (
    RasterAnalysisSourceReference,
    TemporalRasterSelection,
    TemporalIntervalSelection,
    ProjectedRasterGrid,
    UploadedRasterReference,
    PinnedRasterReference,
)
from eolab_app.raster.temporal import TemporalObservation
from eolab_app.raster.reader import RasterData, RasterDataset, open_raster_data
from eolab_app.source_files import LeasedSourceFiles, SourceFileError
from eolab_app.upload_storage import UploadStorage, UploadError
from eolab_jobs.scheduling import (
    RequestQueueTimeout,
    RequestSchedulerUnavailable,
    RequestSlots,
)

METADATA_QUEUE_CAPACITY = 32
METADATA_QUEUE_WAIT_SECONDS = 30


@dataclass(frozen=True)
class RasterReadSource:
    """Original raster data available inside an authorized source-access scope.

    Attributes:
        data: Confined file or observation consumed only by native readers.
        cache_identity: Source selection identity, including private access when needed.
        version: Public source selection identity, without credentials or paths.
        private: Whether this raster is a browser-owned upload or run file.
        bounds: WGS84 bounds recorded when the grid was admitted, if available.
    """

    data: RasterData
    cache_identity: tuple[object, ...]
    version: str
    private: bool = False
    bounds: tuple[float, float, float, float] | None = None


def raster_read_process(
    writer: Any, reader: Callable[..., Any], arguments: tuple[Any, ...]
) -> None:
    """Run a raster reader in a child process with a 2 GiB Linux memory limit.

    Args:
        writer: Supervisor's result pipe.
        reader: Trusted installed reader, never chosen by an HTTP import name.
        arguments: Authorized paths and validated numerical arguments.
    """

    try:
        if sys.platform == "linux":
            import resource

            resource.setrlimit(resource.RLIMIT_AS, (2 * 1024**3, 2 * 1024**3))
        writer.put(("ok", reader(*arguments)))
    except ValueError as error:
        # Preserve the reader's typed no-overlap/no-valid-values failures so its
        # owning service can produce the same message as for catalog sources.
        writer.put(("invalid", error))
    except Exception:
        writer.put(("error", "The raster could not be read."))


async def read_private_raster(reader: Callable[..., Any], *arguments: Any) -> Any:
    """Read a private raster in a supervised process with a 30-second deadline.

    The supervisor stops and joins the child process before cancellation returns.
    Source acquisition, cache identity and numerical policy remain outside this helper.

    Args:
        reader: Trusted installed numerical reader.
        arguments: Already-authorized reader arguments.

    Returns:
        The value returned by the supplied reader.

    Raises:
        RasterConflictError: If native reading is invalid, fails or times out.
        ValueError: If the reader rejects the data or requested sampling area.
        asyncio.CancelledError: After the child process has stopped.
    """
    try:
        status, result = await run_bounded_process(
            raster_read_process, (reader, arguments), 30
        )
    except ProcessDeadlineError as error:
        raise RasterConflictError(
            "The raster read took too long. Choose a smaller area."
        ) from error
    if status == "invalid":
        raise result
    if status != "ok":
        raise RasterConflictError(result)
    return result


def describe_projected_grid(
    dataset: RasterDataset, target_crs: str
) -> ProjectedRasterGrid:
    """Suggest X/Y pixel sizes in a requested CRS without reading raster values.

    Args:
        dataset: Open, georeferenced source supplying its grid metadata.
        target_crs: User-requested geographic or projected CRS understood by PROJ.

    Returns:
        Exact sizes and an aligned origin for an unrotated same-CRS grid.
        Otherwise, a north-up grid anchored at (0, 0). For another CRS, each
        size is the distance between a pixel axis's projected endpoints at
        the source center, explicitly marked approximate. Rectangular pixels
        retain separate X/Y sizes.

    Raises:
        ValueError: If the CRS or pixel-axis transformation is unavailable, or
            cannot produce finite positive cell sizes in one coordinate unit.
    """
    try:
        target = CRS.from_user_input(target_crs)
        if not (target.is_geographic or target.is_projected):
            raise ValueError(
                "Choose a geographic or projected coordinate system for the raster grid."
            )
        source = CRS.from_wkt(dataset.crs.to_wkt(version="WKT2_2019"))
        x_axis, y_axis = target.axis_info[:2]
        if x_axis.unit_name != y_axis.unit_name:
            raise ValueError("Choose a coordinate system with matching X and Y units.")
        same_crs = source.equals(target, ignore_axis_order=True)
        affine = dataset.transform
        origin = (0.0, 0.0)
        if same_crs:
            sizes = (math.hypot(affine.a, affine.d), math.hypot(affine.b, affine.e))
            if affine.b == 0 and affine.d == 0:
                origin = (affine.c, affine.f)
        else:
            column, row = dataset.width / 2, dataset.height / 2
            positions = (
                affine * (column - 0.5, row),
                affine * (column + 0.5, row),
                affine * (column, row - 0.5),
                affine * (column, row + 0.5),
            )
            transformer = Transformer.from_crs(
                source, target, always_xy=True, force_over=True
            )
            x, y = transformer.transform(*zip(*positions), errcheck=True)
            sizes = (
                math.hypot(x[1] - x[0], y[1] - y[0]),
                math.hypot(x[3] - x[2], y[3] - y[2]),
            )
        if not all(math.isfinite(size) and size > 0 for size in sizes):
            raise ValueError("The requested projection has no usable pixel size here.")
        return ProjectedRasterGrid(
            crs=target.to_string(),
            unit=x_axis.unit_name,
            pixelSize=sizes,
            origin=origin,
            approximate=not same_crs,
        )
    except ProjError as error:
        raise ValueError(
            "The raster pixel size could not be transformed. Check the requested coordinate system."
        ) from error


def describe_raster_data(
    data: RasterData, target_crs: str | None = None
) -> dict[str, Any]:
    """Inspect original raster metadata and report the current readers' supported operations.

    Args:
        data: Authorized original file or selected temporal observation.
        target_crs: Optional CRS for a pixel-size and alignment suggestion.

    Returns:
        Path-free grid metadata and pixel/statistics capability explanations.
        Geographic bounds are null when extent projection is unavailable;
        this does not change the independent numerical capabilities.
        A requested projectedGrid contains metadata only; no raster is prepared.

    Raises:
        ValueError: If georeferencing, file dependencies or the requested grid
            projection are unsupported.
        OSError: If native source metadata cannot be read.
        RasterioError: If native metadata cannot be read.
    """
    with (
        rasterio.Env(GDAL_CACHEMAX=32 * 1024**2),
        open_raster_data(data) as dataset,
    ):
        require_signed_raster_dependencies(dataset, data)
        require_raster_analysis_georeferencing(dataset)
        try:
            require_pixel_source_structure(dataset)
            pixel_reason = None
        except ValueError as error:
            pixel_reason = str(error)
        try:
            require_bounded_source_structure(dataset)
            statistics_reason = None
        except ValueError as error:
            statistics_reason = str(error)
        nodata = dataset.nodata
        try:
            bounds = transform_bounds_to_wgs84(dataset.crs, tuple(dataset.bounds))
            if not all(math.isfinite(value) for value in bounds):
                bounds = None
        except (ValueError, rasterio.errors.RasterioError):
            bounds = None
        authority = dataset.crs.to_authority(confidence_threshold=100)
        metadata = {
            "bounds": bounds,
            "width": dataset.width,
            "height": dataset.height,
            "bands": dataset.count,
            "dtype": dataset.dtypes[0],
            "crs": ":".join(authority) if authority else dataset.crs.to_wkt(version="WKT2_2019"),
            "transform": tuple(dataset.transform)[:6],
            "nodata": nodata if nodata is None or math.isfinite(nodata) else None,
            "capabilities": {
                "pixels": {"supported": pixel_reason is None, "reason": pixel_reason},
                "statistics": {
                    "supported": statistics_reason is None,
                    "reason": statistics_reason,
                },
            },
        }
        if target_crs is not None:
            metadata["projectedGrid"] = describe_projected_grid(
                dataset, target_crs
            ).model_dump()
        return metadata


async def read_raster_metadata(
    data: RasterData, target_crs: str | None = None
) -> dict[str, Any]:
    """Inspect the open source's grid and bounds in a supervised native process.

    Args:
        data: Raster retained by the caller for the duration of the read.
        target_crs: Optional projection for a pixel-size suggestion.

    Returns:
        Grid metadata, map bounds and supported reader capabilities.

    Raises:
        RasterConflictError: If native inspection fails or times out.
        asyncio.CancelledError: After the child process stops.
    """
    try:
        return await read_private_raster(describe_raster_data, data, target_crs)
    except ValueError as error:
        raise RasterConflictError(str(error)) from error


class RasterSourceAccess:
    """Open original raster data through its catalog or private file authority."""

    def __init__(
        self,
        catalog: RasterSourceAuthorizer,
        files: LeasedSourceFiles | None = None,
        uploads: UploadStorage | None = None,
        pins: "RasterPinCatalog | None" = None,
    ) -> None:
        """Configure original-source access for catalog rasters, uploads and run files.

        Args:
            catalog: Resolves admitted raster files and temporal observations.
            files: Optional private immutable-file access composed by the application.
            pins: Immutable raster authority for session and shared pins.
            uploads: Optional shared authority for browser-owned uploaded files.
        """
        self.catalog, self.files = catalog, files
        self.pins = pins
        self.uploads = uploads
        self._waiting_metadata = 0

    @asynccontextmanager
    async def open(
        self,
        reference: RasterAnalysisSourceReference,
        owner: str | None = None,
        upload_owner: str | None = None,
    ) -> AsyncIterator[RasterReadSource]:
        """Return original raster data, retaining private files for the complete read.

        Args:
            reference: Validated file identity or temporal observation selection.
            owner: Server-derived Processing session hash for private run files.
            upload_owner: Separate browser hash authorizing uploaded rasters.

        Yields:
            Authorized original raster with an ownership-aware cache identity.

        Raises:
            RasterFeatureError: On invalid catalog metadata or a non-raster artifact.
            SourceFileError: If private source access is unavailable or changes.
            Exception: If the owning authority rejects access.
        """
        if isinstance(reference, UploadedRasterReference):
            if self.uploads is None or upload_owner is None:
                raise SourceFileError(
                    "This raster upload is unavailable to this browser.", 404
                )
            try:
                async with self.uploads.open_source(
                    upload_owner, reference.upload_id, "raster"
                ) as (metadata, path):
                    yield RasterReadSource(
                        path,
                        ("uploadedRaster", upload_owner, str(metadata.id)),
                        str(metadata.id),
                        True,
                    )
            except UploadError as error:
                raise SourceFileError(str(error), error.status) from error
            return
        if isinstance(reference, (CatalogRasterRequest, TemporalRasterSelection, PinnedRasterReference)):
            yield await self.resolve(reference, owner)
            return
        if self.files is None or owner is None:
            raise SourceFileError(
                "This raster result is unavailable to this session.", 404
            )
        async with self.files.open(
            owner, reference.job_id, reference.artifact_id
        ) as source:
            if source.media_type != "image/tiff":
                raise RasterAssetError("Choose a GeoTIFF raster result.")
            yield RasterReadSource(
                source.path,
                (
                    "runArtifact",
                    owner,
                    reference.job_id,
                    reference.artifact_id,
                    source.sha256,
                    source.size,
                ),
                source.sha256,
                True,
            )

    async def resolve(
        self,
        reference: RasterAnalysisSourceReference,
        owner: str | None = None,
        upload_owner: str | None = None,
        *,
        for_external_reader: bool = False,
    ) -> RasterReadSource:
        """Authorize an original raster for the ordinary short-read pipeline.

        Args:
            reference: Validated file identity or temporal observation selection.
            owner: Server-derived session hash for a private output.
            upload_owner: Separate browser hash authorizing uploaded rasters.
            for_external_reader: Prepare an uploaded original for a reader on
                the shared read-only volume after authorization.

        Returns:
            Original file or observation and its selection identity, without a retention lease.

        Raises:
            RasterFeatureError: If catalog authorization or the format fails.
            SourceFileError: If ownership, expiry or file resolution fails.
        """
        if isinstance(reference, UploadedRasterReference):
            if self.uploads is None or upload_owner is None:
                raise SourceFileError(
                    "This raster upload is unavailable to this browser.", 404
                )
            try:
                metadata, path = await asyncio.to_thread(
                    self.uploads.get_upload_source,
                    upload_owner,
                    reference.upload_id,
                    "raster",
                    for_external_reader=for_external_reader,
                )
            except UploadError as error:
                raise SourceFileError(str(error), error.status) from error
            return RasterReadSource(
                path,
                ("uploadedRaster", upload_owner, str(metadata.id)),
                str(metadata.id),
                True,
            )
        if isinstance(reference, PinnedRasterReference):
            if self.pins is None:
                raise SourceFileError("Pinned layers are unavailable.", 503)
            path, record = await self.pins.resolve(reference.pin_id, owner)
            return RasterReadSource(
                path,
                ("pinnedRaster", reference.pin_id),
                hashlib.sha256(reference.pin_id.encode()).hexdigest(),
                True,
                bounds=record.grid_bounds,
            )
        if isinstance(reference, TemporalRasterSelection):
            (observation,) = await self.catalog.get_observations(reference)
            identity = (
                "temporal",
                reference.collection_id,
                reference.item_id,
                reference.variable,
                reference.time.isoformat(),
            )
            version = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
            return RasterReadSource(observation, identity, version)
        if isinstance(reference, CatalogRasterRequest):
            source = await self.catalog.authorize(reference)
            identity = (
                reference.collection_id,
                reference.item_id,
                source.source_signature,
            )
            version = hashlib.sha256(
                json.dumps(identity, default=str).encode()
            ).hexdigest()
            return RasterReadSource(source.source_path, ("catalog", *identity), version)
        if self.files is None or owner is None:
            raise SourceFileError(
                "This raster result is unavailable to this session.", 404
            )
        source = await self.files.resolve(
            owner, reference.job_id, reference.artifact_id
        )
        if source.media_type != "image/tiff":
            raise RasterAssetError("Choose a GeoTIFF raster result.")
        return RasterReadSource(
            source.path,
            (
                "runArtifact",
                owner,
                reference.job_id,
                reference.artifact_id,
                source.sha256,
                source.size,
            ),
            source.sha256,
            True,
        )

    @asynccontextmanager
    async def open_for_metadata(
        self,
        slots: RequestSlots,
        reference: RasterAnalysisSourceReference,
        owner: str | None = None,
        upload_owner: str | None = None,
    ) -> AsyncIterator[RasterReadSource]:
        """Hold native metadata capacity and retain the selected raster for its reader.

        Queued requests hold no source lease. Private files remain retained until
        the supervised reader exits and the caller leaves this scope.

        Args:
            slots: Shared interactive capacity for native metadata reads.
            reference: Validated catalog, observation, upload or result identity.
            owner: Processing browser identity for a private result.
            upload_owner: Upload browser identity for a private GeoTIFF.

        Yields:
            The source for a supervised metadata read. A private file path may
            be released when this scope exits.

        Raises:
            SourceFileError: If authorization, expiry or the bounded queue rejects access.
            RasterFeatureError: If the source, native read or shared scheduler fails.
            asyncio.CancelledError: After active native work stops and its source is released.
        """
        if self._waiting_metadata >= METADATA_QUEUE_CAPACITY:
            raise SourceFileError(
                "Too many raster information requests are waiting. Try again shortly.",
                429,
            )
        try:
            async with AsyncExitStack() as active:
                self._waiting_metadata += 1
                try:
                    await active.enter_async_context(
                        slots.acquire("raster.metadata.v1", METADATA_QUEUE_WAIT_SECONDS)
                    )
                finally:
                    self._waiting_metadata -= 1
                async with self.open(reference, owner, upload_owner) as source:
                    yield source
        except RequestQueueTimeout as error:
            raise SourceFileError(
                "The raster information request waited too long to start. Try again shortly.",
                429,
            ) from error
        except RequestSchedulerUnavailable as error:
            raise RasterUpstreamError(
                "The job scheduler is unavailable. Try again shortly."
            ) from error

    async def describe(
        self,
        slots: RequestSlots,
        reference: RasterAnalysisSourceReference,
        owner: str | None = None,
        upload_owner: str | None = None,
        *,
        target_crs: str | None = None,
    ) -> dict[str, Any]:
        """Return original metadata and capabilities without exposing source paths.

        Args:
            slots: Shared capacity held from admission through private source cleanup.
            reference: Requested file identity or temporal observation selection.
            owner: Server-derived private session hash when required.
            upload_owner: Separate browser hash authorizing uploaded rasters.
            target_crs: Optional output CRS for a pixel-size suggestion.

        Returns:
            Source reference, selection version, grid metadata and current reader support.

        Raises:
            RasterFeatureError: On unsupported or unavailable raster content.
            SourceFileError: On failed authorization, queue capacity, wait deadline
                or lifetime checks.
            asyncio.CancelledError: After active native reading and source cleanup stop.
        """
        async with self.open_for_metadata(
            slots, reference, owner, upload_owner
        ) as source:
            metadata = await read_raster_metadata(source.data, target_crs)
            return {
                "source": reference.model_dump(by_alias=True),
                "version": source.version,
                **metadata,
            }

    async def get_observations(
        self,
        selection: TemporalIntervalSelection,
    ) -> tuple[TemporalObservation, ...]:
        """Return ordered observations and their time support for a requested period.

        Args:
            selection: Path-free dataset, variable and requested period.

        Returns:
            Ordered available observations, retaining their original time support.
            Gaps remain absent; the caller decides how to summarize them.

        Raises:
            RasterFeatureError: If the Catalog or selected source cannot be read.
        """
        return await self.catalog.get_observations(selection)

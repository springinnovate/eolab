"""Application workflow coordinating authoritative raster publication."""

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
import logging
from pathlib import Path
from typing import cast
import re
from uuid import UUID, uuid4
from weakref import WeakValueDictionary

from eolab_app.raster.geoserver import GEOSERVER_WORKSPACE_NAME
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.mounted_data import LocalDataset
from eolab_app.raster.models import (
    CatalogRasterRequest,
    PublishedRaster,
)
from eolab_app.raster.ports import RasterCatalog, RasterPublisher
from eolab_app.raster.sources import (
    MountedRasterResolver,
    PublishedRasterRegistry,
)
from eolab_app.raster.source_access import RasterSourceAccess, read_raster_metadata
from eolab_app.raster.source_models import (
    RasterSourceRequest,
    RunArtifactReference,
    PinnedRasterReference,
    UploadedRasterReference,
    TemporalRasterSelection,
)
from eolab_app.raster.temporal import TemporalObservation
from eolab_app.raster.errors import (
    RasterConflictError,
    RasterFeatureError,
    RasterRequestError,
)
from eolab_app.source_files import SourceFileError
from eolab_jobs.scheduling import RequestSlots

def is_temporal_raster_layer(layer_name: str) -> bool:
    """Return whether a GeoServer layer name identifies a temporal observation.

    Args:
        layer_name: Qualified layer or unqualified GeoServer store name.

    Returns:
        Whether the name belongs to the reserved, opaque slice namespace.
    """
    return re.fullmatch(r"(?:eolab:)?slice_[a-f0-9]{32}", layer_name) is not None


def temporary_raster_source(layer_name: str) -> RunArtifactReference | None:
    """Recover opaque source IDs from the reserved temporary-publication namespace.

    Args:
        layer_name: Server-owned qualified layer or unqualified coverage-store name.

    Returns:
        Original run/file reference, or None for another publication namespace.
    """
    match = re.fullmatch(r"(?:eolab:)?model_([a-f0-9]{32})_([a-f0-9]{32})", layer_name)
    return (
        RunArtifactReference(kind="runArtifact", jobId=match[1], artifactId=match[2])
        if match
        else None
    )


def pinned_raster_source(layer_name: str) -> PinnedRasterReference | None:
    """Recover a pin identity to recheck access on each WMS request.

    Args:
        layer_name: Qualified layer or unqualified coverage name.

    Returns:
        The pin reference, or None for another publication namespace.
    """
    match = re.fullmatch(r"(?:eolab:)?pin_([a-f0-9]{32})", layer_name)
    return PinnedRasterReference(kind="pinnedRaster", pinId=match[1]) if match else None


def uploaded_raster_source(layer_name: str) -> UploadedRasterReference | None:
    """Recover an uploaded raster ID from its private GeoServer layer name.

    Args:
        layer_name: Qualified layer or unqualified coverage-store name.

    Returns:
        The opaque upload reference, or None for another publication namespace.
    """
    match = re.fullmatch(r"(?:eolab:)?raster_upload_([a-f0-9]{32})", layer_name)
    return (
        UploadedRasterReference(kind="uploadedRaster", uploadId=UUID(hex=match[1]))
        if match
        else None
    )


@dataclass
class _MountedPublication:
    """Keep the Catalog version and confirmed store location of an open raster.

    Attributes:
        request: Catalog identity to reload after a scan.
        version: Mirrored identity, or None if a scan made this layer NAS-only.
        path: Confirmed reader path, or None after an interrupted store update.
        revision: Last Catalog change affecting cached tiles of this layer.
        refresh: Whether to read the new Catalog record before rendering.
        users: Upstream requests still reading the configured store.
    """

    request: CatalogRasterRequest
    version: LocalGeoTiff | LocalDataset | None
    path: Path | None
    revision: int = 0
    refresh: bool = False
    users: int = 0


@dataclass
class _TemporalPublication:
    """Track a temporal layer's identity and in-flight renders until unpublication.

    Attributes:
        published: Stable browser-facing layer identity and bounds.
        version: Admitted archive, when mirrored.
        member: Authorized observation path relative to the archive directory.
        path: Last confirmed reader path, or None after a failed switch.
        users: Active upstream renders that still require its GeoServer layer.
        revoked: Whether an explicit refresh withdrew this layer's identity.
    """

    published: PublishedRaster
    version: LocalDataset | None = None
    member: Path | None = None
    path: Path | None = None
    users: int = 0
    revoked: bool = False


class RasterPublicationService:
    """Publish catalog rasters, uploaded originals and model outputs through GeoServer."""

    def __init__(
        self,
        catalog: RasterCatalog,
        source_resolver: MountedRasterResolver,
        publisher: RasterPublisher,
        raster_registry: PublishedRasterRegistry,
        slots: RequestSlots,
        *,
        source_access: RasterSourceAccess | None = None,
        source_available: Callable[[str, str], Awaitable[bool]] | None = None,
        upload_available: Callable[[UUID], Awaitable[bool]] | None = None,
    ) -> None:
        """Configure publication and cleanup of expired or refreshed layers.

        Args:
            catalog: Authoritative raster catalog port.
            source_resolver: Resolver confined to the scan mount and its optional mirror.
            publisher: Concrete raster rendering adapter.
            raster_registry: Process-local WMS authorization registry.
            slots: Shared capacity for native source inspection before GeoServer publication.
            source_access: Original-file and temporal-observation source authority.
            source_available: Composition-supplied lifetime check for cleanup only.
            upload_available: Upload-authority lifetime check for publication cleanup.
        """
        self._catalog = catalog
        self._source_resolver = source_resolver
        self._publisher = publisher
        self._raster_registry = raster_registry
        self._slots = slots
        self._publish_lock = asyncio.Lock()
        self._temporal_guard = asyncio.Condition(self._publish_lock)
        self._mounted_guards: WeakValueDictionary[str, asyncio.Condition] = (
            WeakValueDictionary()
        )
        self._mounted: dict[str, _MountedPublication] = {}
        self._revision = 0
        self._source_access = source_access
        self._source_available = source_available
        self._upload_available = upload_available
        # A refresh retires active inspection locks. Finished selections keep only their published layer.
        self._observation_reads: WeakValueDictionary[
            TemporalRasterSelection, asyncio.Lock
        ] = WeakValueDictionary()
        self._observations: dict[TemporalRasterSelection, _TemporalPublication] = {}
        self._temporal_layers: dict[str, _TemporalPublication] = {}

    async def publish(
        self,
        request: CatalogRasterRequest | RasterSourceRequest,
        owner: str | None = None,
        upload_owner: str | None = None,
        *,
        on_nas_publication: Callable[[str, str], None] | None = None,
    ) -> PublishedRaster:
        """Publish an authorized raster file or selected temporal observation.

        Args:
            request: Validated catalog identity or explicit original-source reference.
            owner: Server-derived session identity for a temporary output.
            upload_owner: Separate browser identity authorizing an uploaded raster.
            on_nas_publication: Register follow-up work for a successfully published
                NAS raster using its Catalog item ID and eligible version key.

        Returns:
            Browser-safe WMS layer identity and WGS 84 bounding box.

        Raises:
            RasterFeatureError: If the Item, Asset, or rendering adapter fails.
            SourceFileError: If temporary source access or expiry rejects publication.
        """
        if isinstance(request, RasterSourceRequest):
            if isinstance(
                request.source, (RunArtifactReference, UploadedRasterReference, PinnedRasterReference)
            ):
                return await self._publish_temporary(
                    request.source, owner, upload_owner
                )
            if isinstance(request.source, TemporalRasterSelection):
                return await self._publish_observation(request.source)
            request = request.source
        resource_name = request.item_id
        layer_name = f"{GEOSERVER_WORKSPACE_NAME}:{resource_name}"
        guard = self._mounted_guard(layer_name)
        async with guard:
            await guard.wait_for(
                lambda: layer_name not in self._mounted
                or not self._mounted[layer_name].users
            )
            item = await self._catalog.get_item(request)
            path, version = await asyncio.to_thread(
                self._source_resolver.resolve_with_version, item
            )
            previous = self._mounted.get(layer_name)
            if previous is not None:
                previous.path = None
                previous.refresh = True
                if previous.version != version:
                    self._revision += 1
                    previous.revision = self._revision
            if version is None:
                await self._publisher.publish(resource_name, path)
            else:
                await self._publisher.publish(
                    resource_name, path, source_version=version.key
                )
            if version is not None or previous is not None:
                self._mounted[layer_name] = _MountedPublication(
                    request, version, path, previous.revision if previous else 0
                )
            self._raster_registry.authorize(layer_name, (request.collection_id, request.item_id))
            published = PublishedRaster(
                layerName=layer_name,
                bbox=tuple(item["bbox"]),
            )
            if (
                on_nas_publication is not None
                and version is not None
                and path == version.source
            ):
                on_nas_publication(resource_name, version.key)
            return published

    def _mounted_guard(self, name: str) -> asyncio.Condition:
        """Coordinate changes to one store without blocking reads of other rasters.

        Args:
            name: Workspace-qualified layer name.

        Returns:
            The condition retained by active readers, writers and waiters.
        """
        return self._mounted_guards.setdefault(name, asyncio.Condition())

    def map_revision(self, layer_names: tuple[str, ...]) -> int:
        """Distinguish cached or coalesced renders across source updates.

        Args:
            layer_names: Authorized workspace-qualified map layers.

        Returns:
            Latest revision among these layers, unchanged by copying identical pixels.
        """
        return max(
            (
                self._mounted[name].revision
                for name in layer_names
                if name in self._mounted
            ),
            default=0,
        )

    async def invalidate_mounted_items(
        self, item_keys: tuple[tuple[str, str], ...]
    ) -> None:
        """Retire cached map data and require fresh metadata on the next authorized read.

        Args:
            item_keys: Catalog identities committed or retired by the scanner.
        """
        for collection, identifier in item_keys:
            name = f"{GEOSERVER_WORKSPACE_NAME}:{identifier}"
            if name not in self._mounted and name not in self._mounted_guards:
                continue
            async with self._mounted_guard(name):
                record = self._mounted.get(name)
                if record is not None and record.request.collection_id == collection:
                    self._revision += 1
                    record.revision = self._revision
                    record.refresh = True

    @asynccontextmanager
    async def _use_mounted(self, name: str) -> AsyncIterator[None]:
        """Follow a completed copy and keep its store stable during one render.

        Args:
            name: Authorized workspace-qualified layer name.

        Yields:
            Control while the selected GeoTIFF stays configured in GeoServer.

        Raises:
            RasterFeatureError: A source or its GeoServer publication is unavailable.
        """
        guard = self._mounted_guard(name)
        async with guard:
            while True:
                record = self._mounted[name]
                version = record.version
                local = None
                if not record.refresh and version is not None:
                    local = await asyncio.to_thread(
                        self._source_resolver.published_copy, version
                    )
                    if record.path == (local or version.source):
                        break
                elif not record.refresh and record.path is not None:
                    break
                if record.users:
                    await guard.wait()
                    continue
                if local is None:
                    item = await self._catalog.get_item(record.request)
                    path, version = await asyncio.to_thread(
                        self._source_resolver.resolve_with_version, item
                    )
                else:
                    path = local
                if record.path != path or record.version != version:
                    record.path = None
                    await self._publisher.publish(
                        record.request.item_id,
                        path,
                        source_version=version.key if version else None,
                    )
                    record.path = path
                    record.version = version
                record.refresh = False
                break
            record.users += 1
        try:
            yield
        finally:
            async with guard:
                record.users -= 1
                if not record.users:
                    guard.notify_all()

    async def _publish_observation(
        self, selection: TemporalRasterSelection
    ) -> PublishedRaster:
        """Publish the selected archive GeoTIFF under one process-local layer identity.

        Concurrent requests for the same observation share its native inspection.
        A refresh retires an in-flight inspection before it can publish an old layer.

        Args:
            selection: Validated Catalog variable and exact observation time.

        Returns:
            Ordinary WMS identity and admitted Catalog bounds for the GeoTIFF.

        Raises:
            RasterFeatureError: If source access, metadata reading or publication fails.
        """
        if self._source_access is None:
            raise RasterConflictError("Temporal map display is unavailable.")
        while True:
            read_lock = self._observation_reads.setdefault(selection, asyncio.Lock())
            async with read_lock:
                record = self._observations.get(selection)
                if record is not None:
                    await self._catalog.get_item(selection)
                    return record.published
                async with self._source_access.open_for_metadata(
                    self._slots, selection
                ) as source:
                    # A refresh can retire a reader while it waits for admission.
                    if self._observation_reads.get(selection) is not read_lock:
                        continue
                    observation = cast(TemporalObservation, source.data)
                    try:
                        await read_raster_metadata(observation)
                    except RasterConflictError as error:
                        raise RasterConflictError(
                            "The selected observation could not be opened for map display."
                        ) from error
                item = await self._catalog.get_item(selection)
                async with self._publish_lock:
                    # Refresh can also run while GDAL or Catalog is reading.
                    if self._observation_reads.get(selection) is not read_lock:
                        continue
                    resource_name = f"slice_{uuid4().hex}"
                    version = self._source_resolver.temporal_copy(item)
                    member = None
                    options = {}
                    if version is not None:
                        base = version.source.parent
                        if not observation.path.is_relative_to(base):
                            descriptor = self._source_resolver.published_copy(version)
                            if descriptor is None:
                                continue
                            base = descriptor.parent
                        member = observation.path.relative_to(base)
                        options["source_version"] = version.key
                    await self._publisher.publish(
                        resource_name, observation.path, advertised=False, **options
                    )
                    published = PublishedRaster(
                        layerName=f"{GEOSERVER_WORKSPACE_NAME}:{resource_name}",
                        bbox=tuple(item["bbox"]),
                    )
                    record = _TemporalPublication(published, version, member, observation.path)
                    self._observations[selection] = record
                    self._temporal_layers[published.layer_name] = record
                    self._raster_registry.authorize(published.layer_name, (selection.collection_id, selection.item_id))
                    return published

    @asynccontextmanager
    async def use_layers(self, layer_names: tuple[str, ...]) -> AsyncIterator[None]:
        """Keep each selected store stable until an upstream render finishes.

        Enter inside the scheduled upstream operation so protection lasts until
        that operation finishes, even if its browser request disconnects. An
        explicit refresh revokes queued identities while active renders finish.

        Args:
            layer_names: Layer identities already authorized by the rendering route.

        Yields:
            Control while the requested mounted and temporal publications remain available.

        Raises:
            RasterFeatureError: If a source was withdrawn or its store could not be prepared.
        """
        async with AsyncExitStack() as stack:
            # Opposite layer orders must never wait on each other's active readers.
            for name in sorted(set(layer_names).intersection(self._mounted)):
                await stack.enter_async_context(self._use_mounted(name))
            temporal_names = tuple(
                name for name in layer_names if is_temporal_raster_layer(name)
            )
            if temporal_names:
                await stack.enter_async_context(
                    self._use_temporal_layers(temporal_names)
                )
            yield

    @asynccontextmanager
    async def _use_temporal_layers(
        self, temporal_names: tuple[str, ...]
    ) -> AsyncIterator[None]:
        """Retain temporal publications until an active render finishes.

        Args:
            temporal_names: Selected temporal layers in the scheduled request.

        Yields:
            Control while the temporal publications remain available.

        Raises:
            RasterRequestError: If a temporal identity was revoked while queued.
        """
        records: list[_TemporalPublication] = []
        try:
            for name in sorted(set(temporal_names)):
                async with self._temporal_guard:
                    while True:
                        record = self._temporal_layers.get(name)
                        if record is None or record.revoked:
                            raise RasterRequestError(
                                "This temporal map layer is no longer available. Refresh its dates."
                            )
                        if record.version is None or record.member is None:
                            break
                        target = await asyncio.to_thread(
                            self._source_resolver.observation_path, record.version, record.member
                        )
                        if target == record.path:
                            break
                        if record.users:
                            await self._temporal_guard.wait()
                            continue
                        record.path = None
                        await self._publisher.publish(
                            name.split(":", 1)[1], target, advertised=False,
                            source_version=record.version.key,
                        )
                        record.path = target
                        break
                    records.append(record)
                    record.users += 1
            yield
        finally:
            if records:
                async with self._publish_lock:
                    for record in records:
                        record.users -= 1
                    self._temporal_guard.notify_all()
                    try:
                        await self._cleanup_temporal_publications(
                            tuple(
                                record.published.layer_name.split(":", 1)[1]
                                for record in records
                                if record.revoked
                            )
                        )
                    except RasterFeatureError:
                        # Cleanup must not replace a completed tile or its read error.
                        logging.getLogger(__name__).warning(
                            "Temporal publication cleanup will retry."
                        )

    async def invalidate_temporal_items(
        self, item_keys: tuple[tuple[str, str], ...]
    ) -> None:
        """Revoke observation layers of datasets written by an explicit scan.

        Revocation is immediate and does not require GeoServer to be available.
        Active renders keep their publications until completion. Cleanup removes
        obsolete GeoServer resources without deleting original archive files.

        Args:
            item_keys: Collection and Item IDs successfully written by the scan.
        """
        refreshed = set(item_keys)
        async with self._publish_lock:
            for selection in set(self._observations).union(self._observation_reads):
                if (selection.collection_id, selection.item_id) in refreshed:
                    self._observation_reads.pop(selection, None)
                    record = self._observations.pop(selection, None)
                    if record is not None:
                        record.revoked = True
                        self._raster_registry.revoke(record.published.layer_name)

    async def _cleanup_temporal_publications(self, names: tuple[str, ...]) -> None:
        """Remove revoked idle layers and publications left by a previous process.

        Called with the publication lock held. Original archive files are never
        deleted. A failed unpublication remains available for a later retry.

        Args:
            names: Unqualified temporary store names returned by GeoServer or
                released by completed renders.

        Raises:
            RasterFeatureError: If GeoServer cleanup must be retried.
        """
        for name in names:
            if not is_temporal_raster_layer(name):
                continue
            layer_name = f"{GEOSERVER_WORKSPACE_NAME}:{name}"
            record = self._temporal_layers.get(layer_name)
            if record is not None and (not record.revoked or record.users):
                continue
            await self._publisher.remove(name)
            self._temporal_layers.pop(layer_name, None)

    async def _publish_temporary(
        self,
        reference: RunArtifactReference | UploadedRasterReference | PinnedRasterReference,
        owner: str | None,
        upload_owner: str | None = None,
    ) -> PublishedRaster:
        """Display a saved grid at its verified bounds or inspect a new private file.

        Args:
            reference: Opaque original-file identity, never a client path.
            owner: Server-derived session identity.
            upload_owner: Separate browser identity for uploaded rasters.

        Returns:
            Normal WMS publication details for the original raster.

        Raises:
            SourceFileError: If ownership, expiry or source resolution fails.
            RasterConflictError: If its extent is unavailable.
            RasterFeatureError: If GeoServer cannot publish the raster.
        """

        if self._source_access is None:
            raise SourceFileError("Temporary raster publication is unavailable.", 503)
        source = await self._source_access.resolve(
            reference, owner, upload_owner, for_external_reader=True
        )
        if isinstance(reference, PinnedRasterReference):
            bounds = source.bounds
        else:
            async with self._source_access.open_for_metadata(
                self._slots, reference, owner, upload_owner
            ) as retained:
                try:
                    metadata = await read_raster_metadata(retained.data)
                except RasterConflictError as error:
                    raise RasterConflictError(
                        "This raster could not be opened. Reopen its source and try again."
                    ) from error
            bounds = metadata["bounds"]
        if bounds is None:
            raise RasterConflictError("This raster cannot be placed on the map.")
        resource_name = (
            f"raster_upload_{reference.upload_id.hex}"
            if isinstance(reference, UploadedRasterReference)
            else f"pin_{reference.pin_id}"
            if isinstance(reference, PinnedRasterReference)
            else f"model_{reference.job_id}_{reference.artifact_id}"
        )
        async with self._publish_lock:
            await self._publisher.publish(
                resource_name, cast(Path, source.data), advertised=False
            )
            await self._source_access.resolve(reference, owner, upload_owner)
            layer_name = f"{GEOSERVER_WORKSPACE_NAME}:{resource_name}"
            self._raster_registry.authorize(layer_name)
            return PublishedRaster(layerName=layer_name, bbox=bounds)

    async def authorize_layers(
        self,
        layer_names: tuple[str, ...],
        owner: str | None,
        upload_owner: str | None = None,
    ) -> bool:
        """Check private source ownership before normal WMS or cached composite delivery.

        Args:
            layer_names: Requested server publication names.
            owner: Current server-derived session identity, never supplied in the URL.
            upload_owner: Separate current upload-browser identity.

        Returns:
            Whether any layer requires a private, non-cacheable browser response.

        Raises:
            SourceFileError: If ownership, expiry or original-file access fails.
        """
        private = False
        for name in layer_names:
            reference = (temporary_raster_source(name) or uploaded_raster_source(name)
                         or pinned_raster_source(name))
            if reference is None:
                continue
            private = True
            if self._source_access is None:
                raise SourceFileError("This raster result is unavailable.", 404)
            await self._source_access.resolve(reference, owner, upload_owner)
        return private

    async def cleanup_mounted(
        self,
        catalog_ids: set[str],
        scan_root: Path,
        *,
        verify_source: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Retire missing mounted rasters left by earlier app processes.

        Inspect unowned stores outside the publication lock. Recheck the registry
        under the lock so a concurrent publication always wins.

        Args:
            catalog_ids: Current item IDs in the mounted GeoTIFF collection.
            scan_root: Read-only source mount shared with GeoServer.
            verify_source: Optional share check before removing each store.

        Raises:
            Exception: If discovery or removal fails and should be retried.
        """
        names = await self._publisher.missing_mounted_layers(catalog_ids, scan_root)
        for name in names:
            layer = f"{GEOSERVER_WORKSPACE_NAME}:{name}"
            async with self._mounted_guard(layer):
                if self._raster_registry.catalog_item(layer) is None:
                    if verify_source is not None:
                        await verify_source()
                    await self._publisher.remove(name)

    async def cleanup(self) -> None:
        """Remove obsolete private and temporal publications, including restart leftovers.

        Original file deletion remains with each source owner. This service only
        removes GeoServer resources. Unavailable GeoServer leaves cleanup retryable.

        Raises:
            Exception: If discovery, lifetime checks or unpublication fails; retry later.
        """
        async with self._publish_lock:
            names = await self._publisher.temporary_layers()
            await self._cleanup_temporal_publications(names)
            for name in names:
                pin = pinned_raster_source(name)
                if pin is not None:
                    pins = self._source_access.pins if self._source_access else None
                    if pins and not await asyncio.to_thread(pins.available, pin.pin_id):
                        await self._publisher.remove(name)
                        self._raster_registry.revoke(f"{GEOSERVER_WORKSPACE_NAME}:{name}")
                    continue
                upload = uploaded_raster_source(name)
                if upload is not None:
                    if (
                        self._upload_available is not None
                        and not await self._upload_available(upload.upload_id)
                    ):
                        await self._publisher.remove(name)
                        self._raster_registry.revoke(
                            f"{GEOSERVER_WORKSPACE_NAME}:{name}"
                        )
                    continue
                reference = temporary_raster_source(name)
                if reference is None or self._source_available is None:
                    continue
                if not await self._source_available(
                    reference.job_id, reference.artifact_id
                ):
                    await self._publisher.remove(name)
                    self._raster_registry.revoke(f"{GEOSERVER_WORKSPACE_NAME}:{name}")

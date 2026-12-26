"""Application workflow coordinating authoritative vector publication."""

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
import math
from collections import Counter, OrderedDict
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from eolab_app.execution.request_workers import NativeReadStop, run_worker_read
from eolab_app.vector.filters import (
    AppliedVectorFilter,
    CatalogVectorFilterRequest,
    VectorFilter,
    VectorFilterCount,
    validate_filter,
)
from eolab_app.vector.metadata import get_catalog_vector_layer
from eolab_app.rendering.errors import PublishedLayerNotAuthorizedError

from eolab_app.rendering.geoserver import GEOSERVER_WORKSPACE_NAME
from eolab_app.rendering.errors import PublishedLayerChangedError
from eolab_app.vector.errors import (
    VectorConflictError,
    VectorFilterCountCapacityError,
    VectorFilterCountQueueTimeoutError,
    VectorUpstreamError,
)
from eolab_app.vector.models import (
    CatalogVectorRequest,
    VectorLayer,
    PublishedVector,
    original_vector_resource_name,
    with_calculated_fields,
)
from eolab_app.vector.ports import VectorCatalog, VectorPublisher, VectorFieldReader
from eolab_app.vector.sources import (
    MountedVectorResolver,
    PublishedVectorRegistry,
)
from eolab_app.vector.styles import default_vector_style, calculated_field_expressions
from eolab_app.vector.artifact_sources import (
    ArtifactVectorSourceResolver,
    parse_artifact_vector_name,
)
from eolab_app.source_files import SourceFileError, finish_source_task
from eolab_jobs.scheduling import (
    RequestQueueFull,
    RequestQueueTimeout,
    RequestSchedulerUnavailable,
    RequestSlots,
)


@dataclass
class _MountedVector:
    """Track an admitted layer while its GeoServer datastore changes mounts.

    Attributes:
        layer: Assessed layer and original file version.
        path: Last confirmed store path, or None after a failed switch.
        users: Active GeoServer reads holding this publication.
        refresh: Whether the Catalog has published a replacement since the last read.
    """

    layer: VectorLayer
    path: Path | None
    users: int = 0
    refresh: bool = False


class VectorPublicationService:
    """Publish eligible exact vector layers and authorize bounded WMS access."""

    def __init__(
        self,
        catalog: VectorCatalog,
        source_resolver: MountedVectorResolver,
        publisher: VectorPublisher,
        vector_registry: PublishedVectorRegistry,
        field_reader: VectorFieldReader | None = None,
        *,
        count_slots: RequestSlots,
        filter_count_queue_capacity: int = 32,
        filter_count_queue_wait_seconds: float = 30,
        artifact_sources: ArtifactVectorSourceResolver | None = None,
        source_available: Callable[[str, str], Awaitable[bool]] | None = None,
        upload_available: Callable[[UUID], Awaitable[bool]] | None = None,
    ) -> None:
        """Create a serialized vector publication use case.

        Args:
            catalog: Authoritative vector catalog port.
            source_resolver: Exact source and layer resolver.
            publisher: Convergent GeoServer vector adapter.
            vector_registry: Process-local public-WMS authorization registry.
            field_reader: Existing bounded geometry-free scalar reader for counts.
            count_slots: Shared interactive capacity for uncached native counts.
            filter_count_queue_capacity: Maximum counts allowed to wait for a shared slot.
                A zero limit allows only immediate starts. Cached counts do not wait.
            filter_count_queue_wait_seconds: Maximum wait for a reader, separate
                from the existing 21-second counting deadline.
            artifact_sources: Neutral owned-file access for generated vector layers.
            source_available: Source-owner lifetime check for publication cleanup.
            upload_available: Upload-owner lifetime check for vector cleanup.

        Raises:
            ValueError: If the queue capacity is negative or its wait is not
                finite and positive.
        """
        if filter_count_queue_capacity < 0:
            raise ValueError("Filter count queue capacity must be nonnegative")
        if (
            not math.isfinite(filter_count_queue_wait_seconds)
            or filter_count_queue_wait_seconds <= 0
        ):
            raise ValueError("Filter count queue wait must be finite and positive")
        self._catalog = catalog
        self._source_resolver = source_resolver
        self._publisher = publisher
        self._vector_registry = vector_registry
        self._publish_lock = asyncio.Lock()
        self._mount_guard = asyncio.Condition(self._publish_lock)
        self._mounted: dict[tuple[str, str], _MountedVector] = {}
        self._revision = 0
        self._field_reader = field_reader
        self._count_slots = count_slots
        self._filter_count_queue_capacity = filter_count_queue_capacity
        self._filter_count_queue_wait_seconds = filter_count_queue_wait_seconds
        self._filter_counts: OrderedDict[str, VectorFilterCount] = OrderedDict()
        self._artifact_sources = artifact_sources
        self._source_available = source_available
        self._upload_available = upload_available
        self._upload_readers: Counter[UUID] = Counter()
        self._artifact_readers: dict[tuple[str, str], int] = {}

    async def publish(self, request: CatalogVectorRequest) -> PublishedVector:
        """Resolve and idempotently publish one approved exact vector layer.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            Browser-safe WMS identity, bounds, geometry class, and fixed style.

        Raises:
            VectorFeatureError: If catalog, source, or GeoServer boundaries fail.
            VectorConflictError: If assessment is absent, unsupported, or
                the Catalog source binding is invalid.
        """
        item = await self._catalog.get_item(request)
        source = self._source_resolver.resolve(item)
        return await self.publish_layer(
            get_catalog_vector_layer(item, source, "Visualization"),
            catalog_item=(request.collection_id, request.item_id),
        )

    async def publish_layer(self, layer: VectorLayer, *, catalog_item: tuple[str, str] | None = None) -> PublishedVector:
        """Display an authorized catalog, uploaded or generated vector through GeoServer.

        Args:
            layer: Original file and metadata supplied by its source owner.
            catalog_item: Catalog identity to reauthorize before serving each map image.

        Returns:
            WMS layer name, bounds and the geometry's default appearance.

        Raises:
            VectorPublicationError: If GeoServer cannot publish the source layer.
        """
        async with self._mount_guard:
            if catalog_item is not None:
                while (current := self._mounted.get(catalog_item)) and current.users:
                    await self._mount_guard.wait()
            source = layer.source
            options = (
                {"advertised": False}
                if parse_artifact_vector_name(layer.resource_name)
                else {}
            )
            if layer.display_levels:
                options["display_levels"] = layer.display_levels
            if source.dataset is not None:
                options["source_version"] = source.dataset.key
            style_name = await self._publisher.publish(
                layer.resource_name,
                source.source_format,
                source.source_path,
                source.layer_name,
                layer.geometry_kind,
                **options,
            )
            if catalog_item is not None:
                if source.dataset is not None:
                    self._mounted[catalog_item] = _MountedVector(layer, source.source_path)
                else:
                    self._mounted.pop(catalog_item, None)
            layer_name = f"{GEOSERVER_WORKSPACE_NAME}:{layer.resource_name}"
            self._vector_registry.authorize(
                layer_name,
                source,
                style_name,
                catalog_item=catalog_item,
                inspection_layer_name=(
                    f"{GEOSERVER_WORKSPACE_NAME}:"
                    f"{original_vector_resource_name(layer.resource_name)}"
                    if layer.display_levels
                    else None
                ),
            )
            return PublishedVector(
                layerName=layer_name,
                bbox=layer.bbox,
                geometryKind=layer.geometry_kind,
                styleName=style_name,
                style=default_vector_style(layer.geometry_kind),
            )

    def map_revision(self, names: tuple[str, ...]) -> int:
        """Distinguish cached vector images after a Catalog update.

        Args:
            names: Authorized target and filtered layer names.

        Returns:
            The current vector revision for maps with mirrored sources.
        """
        if self._mounted and any(
            self._vector_registry.private_inputs(name).primary_catalog_item in self._mounted
            for name in names
        ):
            return self._revision
        return 0

    async def invalidate_mounted_items(self, keys: tuple[tuple[str, str], ...]) -> None:
        """Require a current source binding before rendering changed Catalog layers.

        Args:
            keys: Items written or retired by the scanner.
        """
        async with self._mount_guard:
            for key in keys:
                if record := self._mounted.get(key):
                    record.refresh = True
                    self._revision += 1

    @asynccontextmanager
    async def use_mounted_layers(self, names: tuple[str, ...]) -> AsyncIterator[None]:
        """Follow a complete copy between renders while retaining active stores.

        Args:
            names: Authorized ordinary or filtered vector layers in this request.

        Yields:
            Access to all selected datastores for one upstream render.

        Raises:
            PublishedLayerChangedError: The Catalog replaced the approved layer.
            VectorFeatureError: The source or publication is unavailable.
        """
        keys = {
            identity for name in names
            if (identity := self._vector_registry.private_inputs(name).primary_catalog_item)
        }
        held = []
        try:
            for key in sorted(keys):
                async with self._mount_guard:
                    while record := self._mounted.get(key):
                        layer = record.layer
                        source = layer.source
                        version = source.dataset
                        local = await asyncio.to_thread(
                            self._source_resolver.published_copy, version
                        )
                        if record.refresh or (not local and record.path != version.source):
                            item = await self._catalog.get_item(
                                CatalogVectorRequest(collectionId=key[0], itemId=key[1])
                            )
                            active = await asyncio.to_thread(self._source_resolver.resolve, item)
                            if not active.same_binding(source):
                                raise PublishedLayerChangedError(
                                    "This vector dataset changed. Reload the layer."
                                )
                            record.refresh = False
                            local = active.source_path
                        path = local or version.source
                        if record.path != path:
                            if record.users:
                                await self._mount_guard.wait()
                                continue
                            record.path = None
                            await self._publisher.publish(
                                layer.resource_name, source.source_format, path,
                                source.layer_name, layer.geometry_kind,
                                display_levels=layer.display_levels, source_version=version.key,
                            )
                            record.path = path
                        record.users += 1
                        held.append(record)
                        break
            yield
        finally:
            async with self._mount_guard:
                for record in held:
                    record.users -= 1
                self._mount_guard.notify_all()

    async def authorize_artifact_layers(
        self, names: tuple[str, ...], owner: str
    ) -> bool:
        """Check result ownership before ordinary WMS or cached composite delivery.

        Args:
            names: Requested original or filtered vector publication names.
            owner: Current browser identity established by the HTTP boundary.

        Returns:
            Whether any requested layer is a private generated vector.

        Raises:
            SourceFileError: If source ownership, expiry or availability rejects access.
        """
        private = False
        for name in names:
            for reference in self._vector_registry.private_inputs(name).artifacts:
                private = True
                if self._artifact_sources is None:
                    raise SourceFileError("This vector result is unavailable.", 404)
                await self._artifact_sources.files.resolve(owner, *reference)
        return private

    @asynccontextmanager
    async def use_artifact_layers(
        self, names: tuple[str, ...], owner: str
    ) -> AsyncIterator[None]:
        """Protect generated files and GeoServer layers until upstream reading stops.

        Args:
            names: Already authorized original or filtered layer names.
            owner: Browser identity, checked again when a queued render starts.

        Yields:
            Control while original files and their publications remain available.

        Raises:
            SourceFileError: If expiry or ownership rejects the queued read.
        """
        references = {reference for name in names for reference in self._vector_registry.private_inputs(name).artifacts}
        if not references:
            yield
            return
        if self._artifact_sources is None:
            raise SourceFileError("This vector result is unavailable.", 404)
        retained: list[tuple[str, str]] = []
        try:
            async with AsyncExitStack() as stack:
                async with self._publish_lock:
                    for reference in references:
                        await stack.enter_async_context(
                            self._artifact_sources.files.open(owner, *reference)
                        )
                        self._artifact_readers[reference] = (
                            self._artifact_readers.get(reference, 0) + 1
                        )
                        retained.append(reference)
                yield
        finally:
            async with self._publish_lock:
                for reference in retained:
                    remaining = self._artifact_readers[reference] - 1
                    if remaining:
                        self._artifact_readers[reference] = remaining
                    else:
                        self._artifact_readers.pop(reference)

    async def cleanup_mounted(
        self,
        catalog_ids: set[str],
        scan_root: Path,
        *,
        verify_source: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Retire missing mounted vectors left by earlier app processes.

        Inspect unowned stores outside the publication lock. Recheck the registry
        under the lock so a concurrent publication always wins.

        Args:
            catalog_ids: Current item IDs in the mounted vector collection.
            scan_root: Read-only source mount shared with GeoServer.
            verify_source: Optional share check before removing each store.

        Raises:
            Exception: If discovery or removal fails and should be retried.
        """
        names = await self._publisher.missing_mounted_layers(catalog_ids, scan_root)
        for name in names:
            async with self._publish_lock:
                layer = f"{GEOSERVER_WORKSPACE_NAME}:{name}"
                if self._vector_registry.private_inputs(layer).primary_catalog_item is None:
                    if verify_source is not None:
                        await verify_source()
                    await self._publisher.remove(name)

    @asynccontextmanager
    async def use_upload_layers(self, identifiers: set[UUID]) -> AsyncIterator[None]:
        """Retain vector upload publications until the upstream read finishes.

        Args:
            identifiers: Upload IDs behind the authorized layers and filters.

        Yields:
            Control while the GeoServer registrations remain in use.
        """
        async with self._publish_lock:
            self._upload_readers.update(identifiers)
        try:
            yield
        finally:
            async with self._publish_lock:
                for identifier in identifiers:
                    self._upload_readers[identifier] -= 1
                    if not self._upload_readers[identifier]:
                        del self._upload_readers[identifier]

    async def cleanup(self) -> None:
        """Remove expired vector publications and cached metadata, including restart leftovers.

        Original file deletion remains with its source owner. Metadata eviction runs
        independently of GeoServer discovery. Active upstream reads retain their publication.

        Raises:
            Exception: If discovery, lifetime checks or GeoServer removal fails.
        """

        async with self._publish_lock:
            retained: dict[tuple[str, str], bool] = {}

            async def result_is_retained(reference: tuple[str, str]) -> bool:
                """Check a result's active readers and lifetime once in this cleanup pass.

                Args:
                    reference: Original run ID and artifact ID.

                Returns:
                    Whether its metadata or GeoServer publication is still needed.
                """
                if self._source_available is None:
                    return True
                if reference not in retained:
                    retained[reference] = bool(
                        self._artifact_readers.get(reference)
                    ) or await self._source_available(*reference)
                return retained[reference]

            if self._artifact_sources is not None:
                for reference in self._artifact_sources.list_cached_references():
                    if not await result_is_retained(reference):
                        self._artifact_sources.forget_metadata(*reference)
            for name in await self._publisher.temporary_layers():
                if name.startswith("upload_"):
                    identifier = UUID(hex=name.removeprefix("upload_"))
                    if (
                        self._upload_available is None
                        or self._upload_readers[identifier]
                        or await self._upload_available(identifier)
                    ):
                        continue
                else:
                    reference = parse_artifact_vector_name(name)
                    if reference is None or await result_is_retained(reference):
                        continue
                self._vector_registry.revoke(f"{GEOSERVER_WORKSPACE_NAME}:{name}")
                await self._publisher.remove(name)

    async def _get_catalog_filter_layer(
        self, request: CatalogVectorFilterRequest
    ) -> VectorLayer:
        """Load the catalog layer whose displayed features will be filtered.

        Args:
            request: Catalog identity and bounded filter rules.

        Returns:
            Original source and its assessed display and attribute metadata.

        Raises:
            VectorConflictError: If assessment, fields, or publication is unavailable.
        """
        item = await self._catalog.get_item(request)
        source = self._source_resolver.resolve(item)
        return with_calculated_fields(
            get_catalog_vector_layer(item, source, "Filtering"),
            request.calculated_fields,
        )

    def _validate_layer_filter(
        self,
        layer: VectorLayer,
        candidate: VectorFilter,
    ) -> tuple[VectorFilter, str]:
        """Check a feature filter against its published source and attribute schema.

        Args:
            layer: Authorized original source and metadata.
            candidate: Attribute rules supplied by the browser.

        Returns:
            Validated rules and the original WMS layer name.

        Raises:
            VectorConflictError: If publication or attribute validation fails.
        """
        try:
            layer_name = f"{GEOSERVER_WORKSPACE_NAME}:{layer.resource_name}"
            authorization = self._vector_registry.require_current(layer_name)
            if not authorization.source.same_binding(layer.source):
                raise VectorConflictError("The published vector binding changed; reload the layer")
        except (PublishedLayerChangedError, PublishedLayerNotAuthorizedError) as error:
            raise VectorConflictError("The vector publication is unavailable; reload the layer") from error
        validated_filter = validate_filter(candidate, layer.fields)
        return validated_filter, layer_name

    async def apply_filter(self, request: CatalogVectorFilterRequest) -> AppliedVectorFilter:
        """Authorize a per-map predicate without changing GeoServer layer state.

        Args:
            request: Catalog identity and complete rule builder state.

        Returns:
            Validated rules and their immutable rendering identity.

        Raises:
            VectorConflictError: If the fields, source binding, or publication is invalid.
        """
        layer = await self._get_catalog_filter_layer(request)
        return await self.apply_layer_filter(layer, request.filter)

    async def apply_layer_filter(
        self,
        layer: VectorLayer,
        candidate: VectorFilter,
    ) -> AppliedVectorFilter:
        """Apply attribute rules to a catalog or uploaded layer's displayed features.

        Args:
            layer: Authorized original source and metadata.
            candidate: Structurally validated filter requested by the browser.

        Returns:
            Validated rules and a WMS identity for the filtered view.

        Raises:
            VectorConflictError: If the source, fields or publication are unavailable.
        """
        validated_filter, published_layer_name = self._validate_layer_filter(
            layer, candidate
        )
        try:
            calculated_field_expressions(
                tuple(value.definition for value in layer.source.calculated_fields)
            )
        except ValueError as error:
            raise VectorConflictError(str(error)) from error
        try:
            layer_name = self._vector_registry.authorize_filter(
                published_layer_name,
                validated_filter,
                tuple(value.definition for value in layer.source.calculated_fields),
            )
        except (PublishedLayerChangedError, PublishedLayerNotAuthorizedError) as error:
            raise VectorConflictError(str(error)) from error
        return AppliedVectorFilter(layerName=layer_name, filter=validated_filter)

    async def count_filter(
        self, request: CatalogVectorFilterRequest
    ) -> VectorFilterCount:
        """Wait for a reader and count the features matching an applied filter.

        Args:
            request: Same Catalog identity and rules used for rendering.

        Returns:
            Cached or newly calculated exact counts. Unavailable counts mean
            reading could not finish within its row/time budget or no reader
            is configured; a busy queue raises a separate error.

        Raises:
            VectorConflictError: If authoritative metadata or source binding is invalid.
            VectorFilterCountCapacityError: If the waiting queue is full.
            VectorFilterCountQueueTimeoutError: If no reader becomes available
                within the queue wait deadline.
            VectorUpstreamError: If the scheduler cannot confirm the read.
            asyncio.CancelledError: If the requesting browser disconnects.
        """
        layer = await self._get_catalog_filter_layer(request)
        return await self.count_layer_filter(layer, request.filter)

    async def count_layer_filter(
        self,
        layer: VectorLayer,
        candidate: VectorFilter,
    ) -> VectorFilterCount:
        """Count matching features on the original layer after acquiring a shared slot.

        Timeout and cancellation signal the native reader, then wait for its
        thread to stop before returning. Source owners may release their file
        leases only after this method exits.

        Args:
            layer: Authorized original source and metadata.
            candidate: Structurally validated filter requested by the browser.

        Returns:
            Exact counts, or an incomplete result when a read reaches its budget.

        Raises:
            VectorConflictError: If source access or attribute validation fails.
            VectorFilterCountCapacityError: If the waiting queue is full.
            VectorFilterCountQueueTimeoutError: If waiting exceeds its deadline.
            VectorUpstreamError: If the scheduler cannot confirm the read.
            asyncio.CancelledError: After the cancelled reader has stopped.
        """
        validated_filter, published_layer_name = self._validate_layer_filter(
            layer, candidate
        )
        source = layer.source
        total = layer.feature_count
        if not validated_filter.active:
            return VectorFilterCount(matched=total, total=total, complete=True)
        key = (
            repr((published_layer_name, source)) + validated_filter.model_dump_json()
        )
        if key in self._filter_counts:
            self._filter_counts.move_to_end(key)
            return self._filter_counts[key]
        if self._field_reader is None:
            return VectorFilterCount()
        try:
            async with self._count_slots.acquire(
                "vector.filter-count.v1",
                self._filter_count_queue_wait_seconds,
                max_waiting=self._filter_count_queue_capacity,
            ):
                cancel_event = NativeReadStop()
                task = asyncio.create_task(
                    run_worker_read(
                        self._field_reader.count_filter,
                        source,
                        validated_filter,
                        1_000_000,
                        cancel_event,
                    )
                )
                try:
                    result = await asyncio.wait_for(asyncio.shield(task), timeout=21)
                except TimeoutError:
                    return VectorFilterCount()
                finally:
                    cancel_event.set()
                    await finish_source_task(task)
        except RequestQueueFull as error:
            raise VectorFilterCountCapacityError(
                "The filter count queue is full. The filter is still applied; "
                "apply it again to retry counting."
            ) from error
        except RequestQueueTimeout as error:
            raise VectorFilterCountQueueTimeoutError(
                "The filter count waited too long for a reader. The filter is "
                "still applied; apply it again to retry counting."
            ) from error
        except RequestSchedulerUnavailable as error:
            raise VectorUpstreamError(
                "The job scheduler is unavailable. Try again shortly."
            ) from error
        if result.complete and result.total != total:
            raise VectorConflictError(
                "The feature count read from the file disagrees with the layer metadata"
            )
        if result.complete:
            self._filter_counts[key] = result
            while len(self._filter_counts) > 256:
                self._filter_counts.popitem(last=False)
        return result

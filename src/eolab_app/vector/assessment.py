"""Authoritative catalog vector visualization assessment workflows."""

from pathlib import Path
from typing import Any

from eolab_app.catalog.handlers import (
    DatasetBuildError,
    DatasetHandlerRegistry,
    create_default_dataset_handler_registry,
)
from eolab_app.catalog.models import DatasetCandidate
from eolab_app.catalog.metadata import run_catalog_read
from eolab_app.catalog.descriptors import (
    preserve_admitted_descriptor_metadata,
    publish_descriptor_assets,
)
from eolab_app.catalog.vector import MOUNTED_VECTOR_COLLECTION_ID
from eolab_app.vector.errors import (
    VectorAssetError,
    VectorConflictError,
    VectorUpstreamError,
)
from eolab_app.vector.models import (
    CatalogVectorRequest,
    ResolvedVectorSource,
    VECTOR_READER_CONTRACT,
    VECTOR_RENDERING_METADATA_KEY,
    VECTOR_RENDERING_POLICY,
    VectorGeometryKind,
    VectorReaderAssessment,
)
from eolab_app.vector.ports import VectorCatalog, VectorReaderAssessor
from eolab_app.vector.sources import MountedVectorResolver
from eolab_jobs.scheduling import RequestSchedulerUnavailable, RequestSlots


_UNSUPPORTED_FORMAT_REASONS = {
    "geojson": (
        "geojson_publication_unsupported",
        "Visualization unavailable: the production GeoServer image has no "
        "bounded mounted-GeoJSON datastore adapter.",
    ),
    "zipped-shapefile": (
        "zipped_shapefile_publication_unsupported",
        "Visualization unavailable: ZIP-contained Shapefiles require a "
        "validated extraction or archive datastore adapter that is not "
        "installed in the production GeoServer image.",
    ),
    "file-geodatabase": (
        "file_geodatabase_publication_unsupported",
        "Visualization unavailable: the production GeoServer image has no "
        "OpenFileGDB datastore for mounted File Geodatabase layers.",
    ),
}
_READER_REASON_TEXT = {
    "geoserver_datastore_unavailable": (
        "Visualization unavailable: the required GeoServer datastore is not "
        "installed in the deployed rendering image."
    ),
    "geoserver_layer_missing": (
        "Visualization unavailable: GeoServer could not find the exact "
        "cataloged layer inside this source. Reassess after repairing it."
    ),
    "geoserver_crs_metadata_incompatible": (
        "Visualization unavailable: GeoServer cannot read this layer's "
        "coordinate reference system metadata."
    ),
    "geoserver_geometry_unreadable": (
        "Visualization unavailable: GeoServer cannot identify a supported "
        "point, line, or polygon geometry for this layer."
    ),
    "geoserver_vector_reader_incompatible": (
        "Visualization unavailable: GeoServer cannot open the exact cataloged "
        "vector layer."
    ),
}


def _rendering_metadata(
    *,
    eligible: bool,
    reason_code: str | None,
    reason: str | None,
    reader_assessment: VectorReaderAssessment | None = None,
) -> dict[str, Any]:
    """Build one complete persisted vector rendering decision.

    Args:
        eligible: Whether publication is currently allowed.
        reason_code: Stable capability classification for an ineligible Item.
        reason: Actionable browser message for an ineligible Item.
        reader_assessment: Optional deployed-reader result.

    Returns:
        JSON-compatible vector rendering metadata.

    Raises:
        ValueError: If eligibility and supplied evidence disagree.
    """
    if eligible != (reason_code is None and reason is None):
        raise ValueError("Vector eligibility must agree with capability reason")
    if eligible and (reader_assessment is None or not reader_assessment.compatible):
        raise ValueError("Eligible vectors require compatible reader evidence")
    return {
        "policy": VECTOR_RENDERING_POLICY,
        "eligible": eligible,
        "reason_code": reason_code,
        "reason": reason,
        "reader_contract": (
            reader_assessment.contract
            if reader_assessment is not None
            else None
        ),
        "reader_compatible": (
            reader_assessment.compatible
            if reader_assessment is not None
            else None
        ),
        "geometry_kind": (
            reader_assessment.geometry_kind
            if reader_assessment is not None
            else None
        ),
    }


class VectorAssessmentFinalizer:
    """Complete vector Items with source-kind and deployed-reader evidence."""

    def __init__(
        self,
        source_resolver: MountedVectorResolver,
        reader_assessor: VectorReaderAssessor,
    ) -> None:
        """Create a finalizer over source and deployed-reader boundaries.

        Args:
            source_resolver: Resolver confined to the shared scan mount.
            reader_assessor: Read-only deployed GeoTools vector probe.
        """
        self._source_resolver = source_resolver
        self._reader_assessor = reader_assessor

    async def finalize(self, item: dict[str, Any]) -> dict[str, Any]:
        """Attach a complete vector visualization decision to one fresh Item.

        Args:
            item: Fresh scanner-owned STAC Item.

        Returns:
            The same Item with normalized source and rendering contracts.

        Raises:
            VectorConflictError: If a mounted source path cannot be resolved.
            VectorUpstreamError: If the deployed reader probe is unavailable.
        """
        if item.get("collection") != MOUNTED_VECTOR_COLLECTION_ID:
            return item
        try:
            source = self._source_resolver.resolve(item)
        except VectorAssetError as error:
            item.setdefault("properties", {})[
                VECTOR_RENDERING_METADATA_KEY
            ] = _rendering_metadata(
                eligible=False,
                reason_code="invalid_source_identity",
                reason=f"Visualization unavailable: {error.detail}.",
            )
            return item

        self._source_resolver.apply_contract(item, source)
        if source.source_kind == "remote":
            item["properties"][VECTOR_RENDERING_METADATA_KEY] = (
                _rendering_metadata(
                    eligible=False,
                    reason_code="remote_source_unsupported",
                    reason=(
                        "Visualization unavailable: remote vector Assets are "
                        "not published as mounted files and credentials are "
                        "never forwarded to GeoServer."
                    ),
                )
            )
            return item
        if source.source_format in _UNSUPPORTED_FORMAT_REASONS:
            reason_code, reason = _UNSUPPORTED_FORMAT_REASONS[
                source.source_format
            ]
            item["properties"][VECTOR_RENDERING_METADATA_KEY] = (
                _rendering_metadata(
                    eligible=False,
                    reason_code=reason_code,
                    reason=reason,
                )
            )
            return item
        if source.source_path is None or source.layer_name is None:
            item["properties"][VECTOR_RENDERING_METADATA_KEY] = (
                _rendering_metadata(
                    eligible=False,
                    reason_code="missing_layer_identity",
                    reason=(
                        "Visualization unavailable: the exact native vector "
                        "layer identity is missing."
                    ),
                )
            )
            return item

        assessment = await self._reader_assessor.assess(
            source.source_format,
            source.source_path,
            source.layer_name,
        )
        if assessment.compatible:
            metadata = _rendering_metadata(
                eligible=True,
                reason_code=None,
                reason=None,
                reader_assessment=assessment,
            )
        else:
            metadata = _rendering_metadata(
                eligible=False,
                reason_code=assessment.reason_code,
                reason=_READER_REASON_TEXT[assessment.reason_code],
                reader_assessment=assessment,
            )
        item["properties"][VECTOR_RENDERING_METADATA_KEY] = metadata
        return item


class VectorAssessmentService:
    """Rebuild and replace one Item's vector visualization assessment."""

    def __init__(
        self,
        scan_mount_path: Path,
        catalog: VectorCatalog,
        source_resolver: MountedVectorResolver,
        finalizer: VectorAssessmentFinalizer,
        dataset_handlers: DatasetHandlerRegistry | None = None,
        *,
        slots: RequestSlots,
    ) -> None:
        """Create the selected-Item assessment workflow.

        Args:
            scan_mount_path: Read-only root containing mounted vector sources.
            catalog: Authoritative vector catalog port.
            source_resolver: Resolver preserving exact source/layer identity.
            finalizer: Shared scan and selected-Item assessment collaborator.
            dataset_handlers: Handler registry used to rebuild source metadata.
            slots: Shared interactive worker capacity for the native rebuild.
        """
        self._scan_mount_path = scan_mount_path
        self._catalog = catalog
        self._source_resolver = source_resolver
        self._slots = slots
        self._finalizer = finalizer
        self._dataset_handlers = (
            dataset_handlers or create_default_dataset_handler_registry()
        )

    async def assess(self, request: CatalogVectorRequest) -> dict[str, Any]:
        """Refresh one Item's technical assessment while retaining admitted studies.

        Curated fields, supporting Assets and descriptor ownership remain those
        of the last Catalog scan. Reassessment never reads changed sidecar YAML.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            Rebuilt and assessed authoritative Item with admitted annotations and
            private original-source records retained for internal consumers.

        Raises:
            VectorFeatureError: If catalog, source, or reader boundaries fail.
            VectorConflictError: If rebuilt identity differs from the selected
                Item or source metadata is unreadable.
            VectorUpstreamError: If the scheduler cannot authorize the native rebuild.
        """
        item = await self._catalog.get_item(request)
        try:
            source = self._source_resolver.resolve(item)
            # Rebuilding a mirrored layer from a local shard would change its
            # Catalog ID and publish the local path as the original address.
            if source.dataset is not None or source.source_kind == "remote":
                updated_item = dict(item)
                updated_item["properties"] = dict(item.get("properties", {}))
            else:
                updated_item = await run_catalog_read(
                    self._slots,
                    "catalog.rebuild-vector-item.v1",
                    _rebuild_vector_item,
                    self._dataset_handlers,
                    self._scan_mount_path,
                    request.item_id,
                    source,
                )
                preserve_admitted_descriptor_metadata(updated_item, item)
        except VectorAssetError:
            updated_item = dict(item)
            updated_item["properties"] = dict(item.get("properties", {}))
        except DatasetBuildError as error:
            raise VectorConflictError(
                "Visualization unavailable: the vector metadata could not be read."
            ) from error
        except RequestSchedulerUnavailable as error:
            raise VectorUpstreamError(
                "The job scheduler is unavailable. Try again shortly."
            ) from error
        if updated_item.get("id") != request.item_id:
            raise VectorConflictError(
                "The mounted vector layer no longer matches the catalog Item"
            )
        updated_item = await self._finalizer.finalize(updated_item)
        publish_descriptor_assets(updated_item)
        await self._catalog.upsert_item(request, updated_item)
        return updated_item


def _rebuild_vector_item(
    handlers: DatasetHandlerRegistry,
    scan_mount: Path,
    item_id: str,
    source: ResolvedVectorSource,
) -> dict[str, Any]:
    """Read one selected vector Item from its original mounted dataset.

    Args:
        handlers: Installed dataset readers.
        scan_mount: Root of the admitted Catalog sources.
        item_id: Selected stable Item identifier.
        source: Validated mounted container and layer identity.

    Returns:
        Rebuilt Item with the selected identity.

    Raises:
        VectorConflictError: If the source is remote or the exact layer is gone.
        Exception: Propagates format-owned metadata failures.
    """
    if source.source_path is None:
        raise VectorConflictError("Remote vectors cannot be rebuilt locally")
    candidate = DatasetCandidate(
        path=source.source_path,
        handler_name=source.source_format,
        component_paths=source.component_paths,
    )
    for item in handlers.build_items(scan_mount, candidate):
        if item.get("id") == item_id:
            return item
    raise VectorConflictError(
        "The exact cataloged vector layer is no longer present in its source"
    )

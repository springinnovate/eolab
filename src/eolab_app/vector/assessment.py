"""Authoritative catalog vector visualization assessment workflows."""

from typing import Any

from eolab_app.catalog.vector import MOUNTED_VECTOR_COLLECTION_ID
from eolab_app.vector.errors import VectorAssetError
from eolab_app.vector.models import (
    CatalogVectorRequest,
    VECTOR_RENDERING_METADATA_KEY,
    VECTOR_RENDERING_POLICY,
    VectorReaderAssessment,
)
from eolab_app.vector.ports import VectorCatalog, VectorReaderAssessor
from eolab_app.vector.sources import MountedVectorResolver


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
        """Check the selected source and record its visualization eligibility.

        Args:
            item: Mutable STAC Item from a scan or a selected Catalog record.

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
    """Update visualization eligibility using the last Catalog scan's metadata."""

    def __init__(
        self, catalog: VectorCatalog, finalizer: VectorAssessmentFinalizer
    ) -> None:
        """Connect selected-Item updates to the scanner's visualization checks.

        Args:
            catalog: Authorized vector Item reads and writes.
            finalizer: Source resolver and deployed reader checks shared with scans.
        """
        self._catalog = catalog
        self._finalizer = finalizer

    async def assess(self, request: CatalogVectorRequest) -> dict[str, Any]:
        """Recheck one layer for visualization and save its assessment.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            The private Item as read, with the new rendering decision. Only that
            decision is saved so an overlapping scan retains its updates.

        Raises:
            VectorFeatureError: If the Item, Catalog, source or reader is unavailable.
        """
        item = await self._catalog.get_item(request)
        updated = await self._finalizer.finalize(
            {**item, "properties": dict(item.get("properties", {}))}
        )
        await self._catalog.save_assessment(
            request, updated["properties"][VECTOR_RENDERING_METADATA_KEY]
        )
        return updated

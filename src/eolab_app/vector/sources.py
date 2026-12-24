"""Locate vector dataset files and track access to their published map layers.

Catalog datasets are located inside the scan mount. Private uploads are looked
up by upload ID and checked against the owning browser.
"""

from collections import OrderedDict
from dataclasses import dataclass, replace
from hashlib import sha256
from threading import Lock
from pathlib import Path
import os
import re
from secrets import token_bytes
from eolab_app.vector.filters import VectorFilter
from eolab_app.catalog_selection import ArtifactVectorSelection, CatalogSelection, DrawingReference, DrawingSelection, UploadedSelection, referenced_layers
from eolab_app.calculated_fields import CalculatedField
from typing import Any
from urllib.parse import unquote, urlsplit
from uuid import UUID

from eolab_app.catalog.asset_access import get_asset_source_href
from eolab_app.mounted_data import LocalDataset, mounted_path

from eolab_app.catalog.filegeodatabase import FILE_GEODATABASE_MEDIA_TYPE
from eolab_app.catalog.geojson import GEOJSON_MEDIA_TYPE
from eolab_app.catalog.geopackage import GEOPACKAGE_MEDIA_TYPE
from eolab_app.catalog.shapefile import (
    REQUIRED_COMPONENT_EXTENSIONS,
    SHAPEFILE_COMPONENT_TYPES,
)
from eolab_app.catalog.zipped_shapefile import ZIP_MEDIA_TYPE
from eolab_app.catalog.vector import MOUNTED_VECTOR_COLLECTION_ID
from eolab_app.rendering.errors import (
    PublishedLayerChangedError,
    PublishedLayerNotAuthorizedError,
)
from eolab_app.vector.errors import (
    VectorAssetError,
    VectorConflictError,
)
from eolab_app.vector.models import (
    ResolvedVectorSource,
    VECTOR_SOURCE_METADATA_KEY,
    VectorFormat,
    VectorSourceKind,
)
from eolab_app.vector.wms_authorization import PublishedVectorAuthorization
from eolab_app.vector_uploads import VectorUpload, VectorUploadStore
from eolab_app.vector.artifact_sources import parse_artifact_vector_name


def resolve_uploaded_vector(
    store: VectorUploadStore,
    owner: str,
    identifier: UUID,
) -> tuple[VectorUpload, ResolvedVectorSource]:
    """Return an upload's metadata and file details for the existing vector readers.

    Args:
        store: Storage containing uploaded GeoPackages and their metadata.
        owner: Server-derived browser identity, never supplied by the client.
        identifier: Validated opaque upload ID.

    Returns:
        Upload metadata and a source object containing the authorized file path,
        format, and layer name. Readers use that object without browser
        credentials. A later read can fail if the owner deletes the upload.

    Raises:
        VectorUploadError: If the upload is unavailable to this browser or storage
            cannot be read.
    """
    metadata, path = store.get_upload_source(owner, identifier)
    return metadata, ResolvedVectorSource(
        source_kind="mounted",
        source_format="geopackage",
        source_path=path,
        asset_key="data",
        layer_name=metadata.layer_name,
    )


_FORMAT_ASSET_CONTRACTS: dict[VectorFormat, tuple[str, str]] = {
    "shapefile": ("shp", SHAPEFILE_COMPONENT_TYPES[".shp"]),
    "geopackage": ("data", GEOPACKAGE_MEDIA_TYPE),
    "geojson": ("data", GEOJSON_MEDIA_TYPE),
    "zipped-shapefile": ("archive", ZIP_MEDIA_TYPE),
    "file-geodatabase": ("data", FILE_GEODATABASE_MEDIA_TYPE),
}


class MountedVectorResolver:
    """Resolve scanner-owned vector Assets without guessing a container layer."""

    def __init__(
        self, scan_mount_path: Path, *, local_data_path: Path | None = None
    ) -> None:
        """Create a resolver confined to the shared read-only mounts.

        Args:
            scan_mount_path: Root shared by scanner, application, and GeoServer.
            local_data_path: Optional managed directory of complete local copies.
        """
        self._scan_mount_path = scan_mount_path
        self._local_data_path = local_data_path

    @classmethod
    def from_environment(cls, scan_mount_path: Path) -> "MountedVectorResolver":
        """Read the optional internal local mount for standalone readers.

        Args:
            scan_mount_path: Read-only source directory in the container.

        Returns:
            Resolver for the two deployment mounts or the NAS alone.
        """
        local = os.environ.get("LOCAL_DATA_PATH")
        return cls(scan_mount_path, local_data_path=Path(local) if local else None)

    def published_copy(self, dataset: LocalDataset) -> Path | None:
        """Check whether the complete vector set is locally readable.

        Args:
            dataset: Authorized version from the private Catalog.

        Returns:
            Local primary path or None when NAS access is needed.
        """
        if self._local_data_path is None:
            return None
        return dataset.published(self._local_data_path)

    def resolve(self, item: dict[str, Any]) -> ResolvedVectorSource:
        """Resolve one authoritative vector Item to its explicit source identity.

        Items must carry ``eolab:vector_source``. Described Assets use their
        private original source URI, not the public download URL. A non-file
        Asset is classified as remote and is never interpreted as a mounted path.

        Args:
            item: Authoritative vector STAC Item.

        Returns:
            Exact source kind, format, mounted path, and native layer identity.

        Raises:
            VectorAssetError: If source, format, Asset, or layer identity is
                missing, contradictory, or outside the scan mount.
            VectorConflictError: If a formerly mounted source is unavailable.
        """
        if item.get("collection") != MOUNTED_VECTOR_COLLECTION_ID:
            raise VectorAssetError("The Item is not a mounted vector dataset")
        source_format, asset_key, layer_name, declared_kind = (
            self._source_contract(item)
        )
        assets = item.get("assets")
        asset = assets.get(asset_key) if isinstance(assets, dict) else None
        source_href = get_asset_source_href(asset) if isinstance(asset, dict) else None
        expected_media_type = _FORMAT_ASSET_CONTRACTS[source_format][1]
        if (
            not isinstance(asset, dict)
            or asset.get("type") != expected_media_type
            or asset.get("roles") != ["data"]
            or not isinstance(source_href, str)
        ):
            raise VectorAssetError(
                f"The Item has no exact {source_format} data Asset"
            )

        asset_uri = urlsplit(source_href)
        if asset_uri.scheme != "file":
            return ResolvedVectorSource(
                source_kind="remote",
                source_format=source_format,
                source_path=None,
                asset_key=asset_key,
                layer_name=layer_name,
            )
        if declared_kind == "remote":
            raise VectorAssetError(
                "The remote vector source contract points to a mounted Asset"
            )
        dataset = LocalDataset.from_asset(self._scan_mount_path, asset, source_href)
        if dataset and dataset.source.as_uri() != source_href:
            dataset = None
        local = self.published_copy(dataset) if dataset else None
        source_path = local or self._resolve_mounted_uri(source_href)
        self._validate_source_path(source_format, source_path)
        component_paths: tuple[Path, ...] = ()
        if source_format == "shapefile":
            component_paths = self._resolve_shapefile_components(
                item, source_path, dataset if local else None
            )
        return ResolvedVectorSource(
            source_kind="mounted",
            source_format=source_format,
            source_path=source_path,
            asset_key=asset_key,
            layer_name=layer_name,
            component_paths=component_paths,
            dataset=dataset,
        )

    def apply_contract(
        self,
        item: dict[str, Any],
        source: ResolvedVectorSource,
    ) -> None:
        """Write the normalized source-kind and container-layer contract.

        Args:
            item: Mutable authoritative STAC Item.
            source: Validated source identity to persist.
        """
        properties = item.setdefault("properties", {})
        properties[VECTOR_SOURCE_METADATA_KEY] = {
            "kind": source.source_kind,
            "format": source.source_format,
            "asset_key": source.asset_key,
            "layer_name": source.layer_name,
        }

    def _source_contract(
        self,
        item: dict[str, Any],
    ) -> tuple[VectorFormat, str, str | None, VectorSourceKind]:
        """Read an Item's explicit source format and layer contract.

        Args:
            item: Authoritative vector STAC Item.

        Returns:
            Format, primary Asset key, exact native layer name, and declared
            source kind.

        Raises:
            VectorAssetError: If the explicit source identity is missing or invalid.
        """
        properties = item.get("properties")
        metadata = (
            properties.get(VECTOR_SOURCE_METADATA_KEY)
            if isinstance(properties, dict)
            else None
        )
        if not isinstance(metadata, dict) or set(metadata) != {
            "kind",
            "format",
            "asset_key",
            "layer_name",
        }:
            raise VectorAssetError("The vector source contract is invalid")
        source_format = metadata.get("format")
        if (
            metadata.get("kind") not in {"mounted", "remote"}
            or source_format not in _FORMAT_ASSET_CONTRACTS
        ):
            raise VectorAssetError("The vector source contract is invalid")
        expected_asset_key = _FORMAT_ASSET_CONTRACTS[source_format][0]
        if metadata.get("asset_key") != expected_asset_key:
            raise VectorAssetError("The vector source Asset identity conflicts")
        layer_name = metadata.get("layer_name")
        if layer_name is not None and (
            not isinstance(layer_name, str) or not layer_name
        ):
            raise VectorAssetError("The vector layer identity is invalid")
        return (
            source_format,
            expected_asset_key,
            layer_name,
            metadata["kind"],
        )

    def _resolve_mounted_uri(self, asset_href: str) -> Path:
        """Resolve one file URI below the configured scan mount.

        Args:
            asset_href: Authoritative scanner-owned Asset URI.

        Returns:
            Canonical existing mounted path.

        Raises:
            VectorAssetError: If the URI escapes the mount.
            VectorConflictError: If the path no longer exists.
        """
        asset_uri = urlsplit(asset_href)
        mount_uri = urlsplit(self._scan_mount_path.resolve().as_uri())
        mount_uri_path = unquote(mount_uri.path).rstrip("/")
        asset_uri_path = unquote(asset_uri.path)
        if (
            asset_uri.scheme != "file"
            or asset_uri.netloc != mount_uri.netloc
            or asset_uri.query
            or asset_uri.fragment
            or not asset_uri_path.startswith(f"{mount_uri_path}/")
        ):
            raise VectorAssetError(
                "The vector Asset is outside the mounted scan source"
            )
        relative_path = Path(asset_uri_path[len(mount_uri_path) + 1:])
        try:
            source_path = (self._scan_mount_path / relative_path).resolve(strict=True)
        except OSError as error:
            raise VectorConflictError("This vector source is unavailable.") from error
        if not source_path.is_relative_to(self._scan_mount_path.resolve()):
            raise VectorAssetError(
                "The vector Asset is outside the mounted scan source"
            )
        return source_path

    @staticmethod
    def _validate_source_path(
        source_format: VectorFormat,
        source_path: Path,
    ) -> None:
        """Require a path shape matching its explicit vector format.

        Args:
            source_format: Format declared by the Item contract.
            source_path: Canonical mounted source path.

        Raises:
            VectorAssetError: If file/directory shape or suffix conflicts.
        """
        suffixes = {
            "shapefile": ".shp",
            "geopackage": ".gpkg",
            "geojson": ".geojson",
            "zipped-shapefile": ".zip",
        }
        if source_format == "file-geodatabase":
            valid = source_path.is_dir() and source_path.suffix.lower() == ".gdb"
        else:
            valid = (
                source_path.is_file()
                and source_path.suffix.lower() == suffixes[source_format]
            )
        if not valid:
            raise VectorAssetError(
                f"The mounted source does not match {source_format}"
            )

    def _resolve_shapefile_components(
        self,
        item: dict[str, Any],
        shapefile_path: Path,
        dataset: LocalDataset | None,
    ) -> tuple[Path, ...]:
        """Resolve every recorded Shapefile component without globbing.

        Args:
            item: Authoritative Shapefile Item.
            shapefile_path: Canonical primary `.shp` path.
            dataset: Entire admitted group when reading the published local files.

        Returns:
            Deterministically ordered canonical component paths.

        Raises:
            VectorAssetError: If required components are absent, ambiguous, or
                do not share the primary file's exact directory and stem.
        """
        assets = item.get("assets")
        if not isinstance(assets, dict):
            raise VectorAssetError("The Shapefile component Assets are missing")
        paths: dict[str, Path] = {}
        for extension in SHAPEFILE_COMPONENT_TYPES:
            asset_key = extension.removeprefix(".").replace(".", "_")
            asset = assets.get(asset_key)
            if asset is None:
                continue
            source_href = (
                get_asset_source_href(asset) if isinstance(asset, dict) else None
            )
            if (
                not isinstance(asset, dict)
                or asset.get("type") != SHAPEFILE_COMPONENT_TYPES[extension]
                or not isinstance(source_href, str)
            ):
                raise VectorAssetError("A Shapefile component Asset is invalid")
            if dataset is None:
                path = self._resolve_mounted_uri(source_href)
            else:
                original = mounted_path(self._scan_mount_path, source_href)
                if original is None or not any(
                    dataset.source.parent / name == original for name, _ in dataset.files
                ):
                    raise VectorAssetError("The component is outside the Shapefile")
                path = shapefile_path.parent / original.name
            if (
                not path.is_file()
                or path.parent != shapefile_path.parent
                or path.name[: -len(extension)].casefold()
                != shapefile_path.stem.casefold()
            ):
                raise VectorAssetError(
                    "Shapefile components do not share one dataset identity"
                )
            paths[extension] = path
        missing = REQUIRED_COMPONENT_EXTENSIONS - paths.keys()
        if missing:
            raise VectorAssetError(
                "The Shapefile is missing required component Assets"
            )
        return tuple(paths[extension] for extension in SHAPEFILE_COMPONENT_TYPES
                     if extension in paths)


@dataclass(frozen=True)
class PrivateVectorInputs:
    """Identify the target catalog layer separately from the sources used to filter its map view.

    The primary catalog item supplies the returned geometry. Predicate catalog items,
    private uploads, artifacts and drawings still require their normal access checks.
    """

    uploads: frozenset[UUID]
    artifacts: frozenset[tuple[str, str]]
    drawings: frozenset[DrawingReference]
    predicate_catalog_items: frozenset[tuple[str, str]] = frozenset()
    primary_catalog_item: tuple[str, str] | None = None

    @property
    def private(self) -> bool:
        """Return whether serving this layer requires a browser ownership check."""
        return bool(self.uploads or self.artifacts or self.drawings)


class PublishedVectorRegistry:
    """Authorize exact immutable vector sources for the public WMS proxy."""

    def __init__(self) -> None:
        """Create an empty process-local vector authorization registry."""
        self._filters: OrderedDict[
            str,
            tuple[str, ResolvedVectorSource, VectorFilter, tuple[CalculatedField, ...], str | None],
        ] = OrderedDict()
        self._filter_lock = Lock()
        self._sources: dict[str, PublishedVectorAuthorization] = {}
        self._catalog_items: dict[str, tuple[str, str]] = {}

    def private_inputs(self, layer_name: str) -> PrivateVectorInputs:
        """Find the private files and drawings behind the target and all its spatial conditions.

        Args:
            layer_name: Requested original layer or opaque filtered view.

        Returns:
            The upload IDs, run/file IDs and drawing references to check before serving it.

        Raises:
            PublishedLayerChangedError: If the filtered view expired.
        """
        references = ()
        if layer_name.startswith("eolab:filtered-"):
            with self._filter_lock:
                view = self._filters.get(layer_name)
            if view is None:
                raise PublishedLayerChangedError("The vector filter expired; reapply it or reload the map")
            layer_name = view[0]
            references = referenced_layers(view[2])
        uploads = {source.uploadId for source in references if isinstance(source, UploadedSelection)}
        artifacts = {(source.jobId, source.artifactId) for source in references if isinstance(source, ArtifactVectorSelection)}
        drawings = {source.polygonArea for source in references if isinstance(source, DrawingSelection) and source.polygonArea}
        if match := re.fullmatch(r"(?:eolab:)?upload_([a-f0-9]{32})", layer_name):
            uploads.add(UUID(hex=match[1]))
        if artifact := parse_artifact_vector_name(layer_name):
            artifacts.add(artifact)
        catalog_items = {(source.collection_id, source.item_id) for source in references if isinstance(source, CatalogSelection)}
        identity = self._catalog_items.get(layer_name)
        return PrivateVectorInputs(
            frozenset(uploads),
            frozenset(artifacts),
            frozenset(drawings),
            frozenset(catalog_items),
            identity,
        )

    def revoke(self, layer_name: str) -> None:
        """Withdraw a publication and its filtered aliases after source expiry.

        Args:
            layer_name: Qualified original GeoServer layer identity.
        """
        self._sources.pop(layer_name, None)
        self._catalog_items.pop(layer_name, None)
        with self._filter_lock:
            for alias, view in tuple(self._filters.items()):
                if view[0] == layer_name:
                    self._filters.pop(alias)

    def authorize(
        self,
        layer_name: str,
        source: ResolvedVectorSource,
        style_name: str,
        *,
        inspection_layer_name: str | None = None,
        catalog_item: tuple[str, str] | None = None,
    ) -> None:
        """Authorize a published source and its fixed default appearance.

        Publishing the same source preserves its style-signing key. Rebinding a
        layer creates a new key, invalidating appearances approved for its old
        source.

        Args:
            layer_name: Workspace-qualified GeoServer WMS layer name.
            source: Exact mounted source and native layer identity.
            style_name: Initialized fixed default WMS style.
            inspection_layer_name: Hidden original-geometry publication for
                display-level sources; ordinary sources use their map layer.
            catalog_item: Persistent collection and item required to serve this layer.
        """
        if catalog_item is not None:
            self._catalog_items[layer_name] = catalog_item
        previous = self._sources.get(layer_name)
        if (
            previous is not None
            and previous.source.same_binding(source)
            and previous.inspection_layer_name == inspection_layer_name
        ):
            self._sources[layer_name] = replace(previous, source=source)
            return
        self._sources[layer_name] = PublishedVectorAuthorization(
            source,
            style_name,
            token_bytes(32),
            inspection_layer_name=inspection_layer_name,
        )

    def authorize_style(
        self,
        layer_name: str,
        source: ResolvedVectorSource,
        style_name: str,
        geometry_name: str | None = None,
    ) -> str:
        """Sign an approved appearance without retaining a per-style entry.

        Args:
            layer_name: Workspace-qualified original publication identity.
            source: Immutable source checked by the style service.
            style_name: Content identity returned by the style preparer.
            geometry_name: GeoServer geometry attribute required by fixed labels.

        Returns:
            Signed style identity the browser sends with its appearance.

        Raises:
            PublishedLayerNotAuthorizedError: If the source is not published.
            PublishedLayerChangedError: If its source binding changed while the
                style was being prepared.
        """
        authorization = self.require_current(layer_name)
        if not authorization.source.same_binding(source):
            raise PublishedLayerChangedError("The vector source binding changed")
        if geometry_name is not None:
            authorization = replace(authorization, geometry_name=geometry_name)
            self._sources[layer_name] = authorization
        return authorization.sign_style_name(style_name)

    def authorize_filter(
        self,
        layer_name: str,
        candidate: VectorFilter,
        calculated_fields: tuple[CalculatedField, ...] = (),
        spatial_ranges: str | None = None,
    ) -> str:
        """Retain a bounded immutable per-map view of a current publication.

        Args:
            layer_name: Original authorized vector publication identity.
            candidate: Catalog-validated filter state.
            calculated_fields: Source-validated view definitions needed by the predicate.
            spatial_ranges: Original feature ID ranges selected by the complete predicate.

        Returns:
            Opaque filtered identity, or the original identity when inactive.

        Raises:
            PublishedLayerChangedError: If a filtered view expired or its binding changed.
            PublishedLayerNotAuthorizedError: If the source is not published.
        """
        authorization = self.require_current(layer_name)
        if candidate.intersections and spatial_ranges is None:
            raise VectorConflictError("Choose the polygon layer again to apply this filter.")
        if not candidate.active and not calculated_fields:
            return layer_name
        identity = (
            repr((layer_name, authorization.source, calculated_fields))
            + candidate.model_dump_json()
        )
        alias = "eolab:filtered-" + sha256(identity.encode("utf-8")).hexdigest()
        with self._filter_lock:
            self._filters[alias] = (
                layer_name,
                authorization.source,
                candidate,
                calculated_fields,
                spatial_ranges,
            )
            self._filters.move_to_end(alias)
            while len(self._filters) > 256:
                self._filters.popitem(last=False)
        return alias

    def require_current(
        self,
        layer_name: str,
    ) -> PublishedVectorAuthorization:
        """Require an authorized layer and any retained per-map filter.

        Args:
            layer_name: Workspace-qualified GeoServer WMS layer name.

        Returns:
            Exact immutable source and its appearance-approval key.

        Raises:
            PublishedLayerNotAuthorizedError: If this process did not authorize
                the layer.
            PublishedLayerChangedError: If a filtered view expired or its Catalog
                source binding no longer matches the publication.
        """
        if layer_name.startswith("eolab:filtered-"):
            with self._filter_lock:
                view = self._filters.get(layer_name)
                if view is None:
                    raise PublishedLayerChangedError("The vector filter expired; reapply it or reload the map")
                self._filters.move_to_end(layer_name)
            base_name, source, candidate, calculated_fields, spatial_ranges = view
            authorization = self.require_current(base_name)
            if not authorization.source.same_binding(source):
                raise PublishedLayerChangedError("The filtered layer binding changed; reapply the filter")
            return replace(
                authorization,
                upstream_layer_name=base_name,
                filter=candidate if candidate.active else None,
                calculated_fields=calculated_fields,
                spatial_ranges=spatial_ranges,
            )
        authorization = self._sources.get(layer_name)
        if authorization is None:
            raise PublishedLayerNotAuthorizedError(
                "The WMS layer has not been approved for visualization"
            )
        return authorization

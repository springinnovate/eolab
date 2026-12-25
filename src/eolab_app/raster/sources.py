"""Mounted raster resolution and process-local source authorization."""

from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from eolab_app.catalog.asset_access import get_asset_source_href

from eolab_app.raster.source_models import (
    TemporalRasterSelection,
    TemporalIntervalSelection,
    TemporalTimeChoices,
    TemporalTimeQuery,
)
from eolab_app.raster.temporal import TemporalObservation

from eolab_app.raster.temporal_source import (
    get_temporal_observations,
    get_temporal_time_choices,
)

from eolab_app.raster.catalog_contract import GEOTIFF_MEDIA_TYPES
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.mounted_data import COPY_KEY, LocalDataset
from eolab_app.raster.errors import (
    RasterAssetError,
    RasterConflictError,
)
from eolab_app.rendering.errors import (
    PublishedLayerNotAuthorizedError,
)
from eolab_app.raster.wms_authorization import PublishedRasterAuthorization


class MountedRasterResolver:
    """Resolve scanner-owned STAC assets on the read-only source or mirror."""

    def __init__(
        self, scan_mount_path: Path, *, local_data_path: Path | None = None
    ) -> None:
        """Create a resolver confined to a configured scan mount.

        Args:
            scan_mount_path: Read-only root shared by scanner and GeoServer.
            local_data_path: Optional read-only store of completed GeoTIFF copies.
        """
        self._scan_mount_path = scan_mount_path
        self._local_data_path = local_data_path

    def resolve(self, item: dict[str, Any]) -> Path:
        """Resolve an Item's original data Asset to a readable mounted GeoTIFF.

        Described Assets retain their private source URI independently of the
        public catalog download URL.

        Args:
            item: Authoritative STAC Item from the catalog.

        Returns:
            Canonical path to the mounted GeoTIFF.

        Raises:
            RasterAssetError: If the data Asset is missing, unavailable, not
                a GeoTIFF, or outside the scan mount.
        """
        return self.resolve_with_version(item)[0]

    def published_copy(self, version: LocalGeoTiff | LocalDataset) -> Path | None:
        """Find a completed copy without touching the source mount.

        Args:
            version: Immutable GeoTIFF identity returned by this resolver.

        Returns:
            Readable local filename or None while the copy is unavailable.
        """
        if self._local_data_path is None:
            return None
        return version.published(self._local_data_path)

    def resolve_with_version(
        self, item: dict[str, Any]
    ) -> tuple[Path, LocalGeoTiff | LocalDataset | None]:
        """Select a readable GeoTIFF and identify the copy a long-lived reader can follow.

        Args:
            item: Authoritative STAC Item from the Catalog.

        Returns:
            Current file and its mirror identity, absent for NAS-only sources.

        Raises:
            RasterAssetError: The asset is unsupported or outside the mount.
            RasterConflictError: Neither copy is available.
        """
        assets = item.get("assets")
        data_asset = assets.get("data") if isinstance(assets, dict) else None
        source_href = (
            get_asset_source_href(data_asset) if isinstance(data_asset, dict) else None
        )
        if not isinstance(data_asset, dict) or (
            data_asset.get("type") not in GEOTIFF_MEDIA_TYPES
            or data_asset.get("roles") != ["data"]
            or not isinstance(source_href, str)
        ):
            raise RasterAssetError(
                "The Item has no supported GeoTIFF data Asset"
            )

        version = None
        if self._local_data_path is not None:
            primary = LocalGeoTiff.from_asset(
                self._scan_mount_path, data_asset, source_href
            )
            if primary and COPY_KEY in data_asset:
                group = LocalDataset.from_asset(
                    self._scan_mount_path, data_asset, source_href
                )
                if group and not group.temporal and group.source == primary.source:
                    version = group
            else:
                version = primary
            if version and (path := self.published_copy(version)):
                return path, version

        asset_uri = urlsplit(source_href)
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
            raise RasterAssetError(
                "The GeoTIFF Asset is outside the mounted scan source"
            )

        relative_path = Path(asset_uri_path[len(mount_uri_path) + 1 :])
        try:
            source_path = (
                self._scan_mount_path / relative_path
            ).resolve(strict=True)
        except OSError as error:
            raise RasterConflictError(
                "The cataloged GeoTIFF is no longer available"
            ) from error
        resolved_mount_path = self._scan_mount_path.resolve()
        if (
            not source_path.is_relative_to(resolved_mount_path)
            or not source_path.is_file()
            or source_path.suffix.lower() not in {".tif", ".tiff"}
        ):
            raise RasterAssetError(
                "The GeoTIFF Asset is outside the mounted scan source"
            )
        return source_path, version

    def temporal_copy(self, item: dict[str, Any]) -> LocalDataset | None:
        """Identify the current observation archive without reading the NAS.

        Args:
            item: Authorized temporal Catalog Item.

        Returns:
            The admitted version when local storage is enabled.
        """
        if self._local_data_path is None:
            return None
        asset = item["assets"]["eolab:temporal-source"]
        version = LocalDataset.from_asset(self._scan_mount_path, asset, asset["href"])
        if version and version.temporal and version.source.as_uri() == asset["href"]:
            return version
        return None

    def observation_path(self, version: LocalDataset, member: Path) -> Path:
        """Follow an admitted observation across mounts without changing its label.

        Args:
            version: Current temporal publication.
            member: Relative member already authorized by the archive index.

        Returns:
            Readable local path or the corresponding confined NAS path.

        Raises:
            RasterConflictError: Neither copy of the selected file is available.
        """
        descriptor = self.published_copy(version)
        if descriptor:
            path = descriptor.parent / member
            try:
                if path.is_file() and path.resolve(strict=True) == path:
                    return path
            except (OSError, RuntimeError):
                pass
        original = version.source.parent / member
        try:
            if original.is_file() and original.resolve(strict=True) == original:
                return original
        except (OSError, RuntimeError):
            pass
        raise RasterConflictError("The selected observation is unavailable.")

    def _local_archive(self, item: dict[str, Any]) -> tuple[dict[str, Any], Path] | None:
        """Select the private copy of the descriptor and observation index together.

        Args:
            item: Authorized temporal Catalog Item.

        Returns:
            Reader-only Item and archive mount or None while the set is incomplete.
        """
        version = self.temporal_copy(item)
        if version is None or not (local := self.published_copy(version)):
            return None
        key = "eolab:temporal-source"
        descriptor = {**item["assets"][key], "href": local.as_uri()}
        return {**item, "assets": {**item["assets"], key: descriptor}}, local.parent

    def get_observations(
        self,
        item: dict[str, Any],
        selection: TemporalRasterSelection | TemporalIntervalSelection,
    ) -> tuple[TemporalObservation, ...]:
        """Return selected published observations confined to this source mount.

        Args:
            item: Authoritative temporal Catalog Item.
            selection: Validated variable and observation or interval.

        Returns:
            Available observations ordered by UTC label.

        Raises:
            RasterFeatureError: If the selection or archive cannot be read.
        """
        if archive := self._local_archive(item):
            local_item, root = archive
            try:
                return get_temporal_observations(
                    local_item, selection, root, require_regular_files=True
                )
            except (RasterConflictError, RasterAssetError, OSError, RuntimeError):
                pass
        return get_temporal_observations(item, selection, self._scan_mount_path)

    def get_time_choices(
        self, item: dict[str, Any], query: TemporalTimeQuery
    ) -> TemporalTimeChoices:
        """List a variable's actual observation labels from its confined archive.

        Args:
            item: Authoritative temporal Catalog Item.
            query: Variable and optional requested UTC month.

        Returns:
            Available months and the selected month's actual timestamps.

        Raises:
            RasterFeatureError: If the variable or source metadata is unavailable.
        """
        if archive := self._local_archive(item):
            local_item, root = archive
            try:
                return get_temporal_time_choices(local_item, query, root)
            except (RasterConflictError, RasterAssetError, OSError, RuntimeError):
                pass
        return get_temporal_time_choices(item, query, self._scan_mount_path)


class PublishedRasterRegistry:
    """Allow WMS access only to raster layers approved by this app process."""

    def __init__(self) -> None:
        """Create an empty process-local raster authorization registry."""
        self._layers: dict[str, tuple[str, str] | None] = {}

    def authorize(
        self,
        layer_name: str,
        catalog_item: tuple[str, str] | None = None,
    ) -> None:
        """Record authorization for a published immutable raster.

        Args:
            layer_name: Workspace-qualified GeoServer layer name.
            catalog_item: Catalog collection and item for mounted or temporal data.
        """
        self._layers[layer_name] = catalog_item

    def catalog_item(self, layer_name: str) -> tuple[str, str] | None:
        """Return the catalog identity behind a registered layer, including temporal slices."""
        return self._layers.get(layer_name)

    def require_current(self, layer_name: str) -> PublishedRasterAuthorization:
        """Look up an authorized raster layer.

        Args:
            layer_name: Workspace-qualified GeoServer layer name.

        Returns:
            Raster-owned WMS request policy for the approved layer.

        Raises:
            PublishedLayerNotAuthorizedError: If the layer is not authorized.
        """
        if layer_name not in self._layers:
            raise PublishedLayerNotAuthorizedError(
                "The WMS layer has not been approved for visualization"
            )
        return PublishedRasterAuthorization()

    def revoke(self, layer_name: str) -> None:
        """Forget one expired publication after its GeoServer cleanup completes.

        Args:
            layer_name: Exact workspace-qualified raster publication.
        """
        self._layers.pop(layer_name, None)

"""Resolve catalog attachment identities to original files inside the scan mount."""

from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.mounted_data import COPY_KEY, LocalDataset, mounted_path

ASSET_SOURCE_KEY = "eolab:asset-source"


def primary_asset_keys(item: dict[str, Any]) -> tuple[str, ...]:
    """Identify the files making up the catalog layer included in a shared map.

    Args:
        item: Authoritative item, including the admitted primary asset for a described dataset.

    Returns:
        Present primary asset keys, including the components of a mounted shapefile.
    """
    assets = item.get("assets", {})
    primary = assets.get("eolab:descriptor-source", {}).get("primary_asset_key")
    if primary and primary != "shp":
        keys = (primary,)
    elif "shp" in assets:
        keys = ("shp", "shx", "dbf", "prj", "cpg")
    else:
        keys = ("data", "archive")
    return tuple(key for key in keys if key in assets)


class CatalogAttachmentNotFound(ValueError):
    """The requested catalog Asset is not an admitted local downloadable file."""


class CatalogAttachmentUnavailable(OSError):
    """A cataloged attachment is missing or cannot currently be read."""


@dataclass(frozen=True)
class CatalogAttachment:
    """An original local file authorized for download through its catalog identity.

    Attributes:
        path: Canonical file path confined to the source or local mount.
        filename: Original name when the file has an opaque storage name.
    """

    path: Path
    filename: str | None = None


def get_asset_source_href(asset: dict[str, Any]) -> str | None:
    """Read an Asset's internal source URI without interpreting its public URL.

    Args:
        asset: Authoritative persisted STAC Asset. Described local Assets carry
            a private source URI; ordinary Assets retain their existing href.

    Returns:
        The original source URI, or None when the persisted source contract is
        malformed. A malformed private source never falls back to a public URL.
    """
    source = asset.get(ASSET_SOURCE_KEY, asset)
    href = source.get("href") if isinstance(source, dict) else None
    return href if isinstance(href, str) else None


def resolve_catalog_attachment(
    asset: object,
    scan_mount: Path,
    *,
    guarded_download: bool = False,
    local_data_path: Path | None = None,
) -> CatalogAttachment:
    """Resolve an admitted local Asset to a downloadable file within its mount.

    Args:
        asset: Stored Asset selected by Collection, Item and Asset identity.
            Only Assets explicitly published with catalog access are admitted.
        scan_mount: Configured read-only root containing the source files.
        guarded_download: The calling catalog boundary authorized this guarded asset.
        local_data_path: Optional read-only mirror for complete admitted file sets.

    Returns:
        The canonical original file, without reading or hashing its payload.

    Raises:
        CatalogAttachmentNotFound: If the Asset is absent, external, malformed,
            outside the mount, or a directory rather than a downloadable file.
        CatalogAttachmentUnavailable: If its formerly admitted file is missing
            or filesystem access fails.
    """
    if (
        not isinstance(asset, dict)
        or not (
            asset.get("eolab:access") == {"kind": "catalog"}
            or (guarded_download and asset.get("eolab:access") == {"kind": "guarded"})
        )
        or ASSET_SOURCE_KEY not in asset
    ):
        raise CatalogAttachmentNotFound(
            "This catalog Asset has no local file download."
        )
    href = get_asset_source_href(asset)
    if href is None:
        raise CatalogAttachmentNotFound("This catalog Asset has no valid local file.")
    if local_data_path is not None and COPY_KEY in asset:
        dataset = LocalDataset.from_asset(scan_mount, asset, href)
        if dataset and (published := dataset.published(local_data_path)):
            source = mounted_path(scan_mount, href)
            if source is not None and any(
                dataset.source.parent / name == source for name, _ in dataset.files
            ):
                relative = source.relative_to(dataset.source.parent)
                return CatalogAttachment(published.parent / relative, source.name)
    elif local_data_path is not None:
        version = LocalGeoTiff.from_asset(scan_mount, asset, href)
        if version and (local := version.published(local_data_path)):
            return CatalogAttachment(path=local, filename=version.source.name)
    try:
        mount = scan_mount.resolve(strict=True)
        mount_uri = urlsplit(mount.as_uri())
        source_uri = urlsplit(href)
        mount_path = unquote(mount_uri.path).rstrip("/")
        source_path = unquote(source_uri.path)
        if (
            source_uri.scheme != "file"
            or source_uri.netloc != mount_uri.netloc
            or source_uri.query
            or source_uri.fragment
            or not source_path.startswith(mount_path + "/")
        ):
            raise CatalogAttachmentNotFound(
                "This file is outside the catalog source mount."
            )
        path = (mount / source_path[len(mount_path) + 1 :]).resolve(strict=True)
        if not path.is_relative_to(mount) or not path.is_file():
            raise CatalogAttachmentNotFound(
                "This catalog Asset is not a downloadable file."
            )
        return CatalogAttachment(path=path)
    except OSError as error:
        raise CatalogAttachmentUnavailable(
            "The cataloged file is unavailable. Refresh the Catalog after restoring the source."
        ) from error

"""Map admitted GeoTIFF identities to immutable, atomically published files."""

import hashlib
import json
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from eolab_app.raster.catalog_contract import GEOTIFF_MEDIA_TYPES
from eolab_app.raster.catalog_metadata import cataloged_source_signature
from eolab_app.raster.errors import RasterConflictError
from eolab_app.raster.source_identity import RasterSourceIdentity
from eolab_infrastructure.local_reads import retain_local_copy


@dataclass(frozen=True, slots=True)
class LocalGeoTiff:
    """One scanner-owned version, independent of the physical copy chosen.

    Attributes:
        source: Original mounted path from the private Catalog URI.
        identity: Source metadata admitted by the scanner.
        key: Opaque storage name derived from the URI and admitted identity.
    """

    source: Path
    identity: RasterSourceIdentity
    key: str

    @classmethod
    def from_asset(
        cls, mount: Path, asset: dict[str, Any], href: str
    ) -> "LocalGeoTiff | None":
        """Identify an admitted data asset without accessing the mounted share.

        Args:
            mount: Absolute scanner root.
            asset: Private Catalog data asset.
            href: Original URI extracted from the asset by the Catalog.

        Returns:
            The versioned local identity, or None for ineligible assets.
        """
        if (
            not isinstance(asset.get("type"), str)
            or asset.get("type") not in GEOTIFF_MEDIA_TYPES
            or asset.get("roles") != ["data"]
        ):
            return None
        try:
            uri = urlsplit(href)
            source = Path(unquote(uri.path, errors="strict"))
            identity = cataloged_source_signature({"assets": {"data": asset}})
        except (ValueError, RasterConflictError):
            return None
        if (
            uri.scheme != "file"
            or uri.netloc
            or uri.query
            or uri.fragment
            or ".." in source.parts
            or not source.is_relative_to(mount)
            or source.suffix.lower() not in {".tif", ".tiff"}
            or "\x00" in str(source)
            or not all(type(value) is int for value in identity.to_catalog())
            or identity.size_bytes <= 0
        ):
            return None
        # Only the private Catalog address and its admitted version form the key.
        address = json.dumps([href, identity.to_catalog()]).encode()
        return cls(source, identity, hashlib.sha256(address).hexdigest())

    @property
    def size_bytes(self) -> int:
        """Return the scanner's file length for transfer progress."""
        return self.identity.size_bytes

    def destination(self, root: Path) -> Path:
        """Map the version to a directory shard in the local store.

        Args:
            root: Dedicated local mount.

        Returns:
            The final name, independent of staging and of the source filename.
        """
        return root / "geotiffs" / self.key[:2] / f"{self.key}.tif"

    def published(self, root: Path) -> Path | None:
        """Return a readable, complete local file or leave the NAS path in use.

        Args:
            root: Dedicated local mount, read-only for application readers.

        Returns:
            A confined file or None if local storage cannot satisfy the read.
        """
        path = self.destination(root)
        try:
            retain_local_copy(root, self.key)
            for folder in (root, path.parent.parent, path.parent):
                if not stat.S_ISDIR(folder.lstat().st_mode):
                    return None
            status = path.lstat()
            if (
                stat.S_ISREG(status.st_mode)
                and status.st_size == self.identity.size_bytes
            ):
                with path.open("rb", buffering=0):
                    return path
        except (OSError, RuntimeError):
            return None
        return None

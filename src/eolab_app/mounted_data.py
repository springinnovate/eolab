"""Identify complete Catalog file sets without consulting the source mount."""

import hashlib
import json
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from eolab_app.raster.source_identity import RasterSourceIdentity
from eolab_infrastructure.local_reads import retain_local_copy

COPY_KEY = "eolab:local-files"
# Compose mounts an empty volume here when local storage is disabled.
LOCAL_DATA_MOUNT = Path("/local-data")


def file_record(source: Path, members: list[Path]) -> dict[str, Any]:
    """Record a complete set at admission without reading file contents.

    Args:
        source: Primary container, raster or descriptor.
        members: Files admitted by the corresponding format reader.

    Returns:
        Private Catalog data shared by all assets of this physical dataset.

    Raises:
        ValueError: A member is a link, non-file or outside the containing folder.
        OSError: An admitted member cannot be inspected.
    """
    files = []
    for path in sorted(members):
        status = path.lstat()
        if not stat.S_ISREG(status.st_mode) or path.resolve(strict=True) != path:
            raise ValueError("Dataset members must be regular files")
        files.append([
            path.relative_to(source.parent).as_posix(),
            RasterSourceIdentity.from_status(status).to_catalog(),
        ])
    return {"source": source.as_uri(), "files": files}


def mounted_path(mount: Path, href: str) -> Path | None:
    """Decode a private file URI without following links or probing the NAS.

    Args:
        mount: Absolute read-only mount recorded by the scanner.
        href: Original URI from the private Catalog.

    Returns:
        A lexical path under the mount, or None for an unsafe or remote URI.
    """
    try:
        uri = urlsplit(href)
        path = Path(unquote(uri.path, errors="strict"))
    except ValueError:
        return None
    if (
        uri.scheme != "file" or uri.netloc or uri.query or uri.fragment
        or not mount.is_absolute() or not path.is_relative_to(mount)
        or path == mount or ".." in path.parts or "\x00" in str(path)
    ):
        return None
    return path


def is_dataset_path(path: Path, root: Path, *, nested: bool = False) -> bool:
    """Recognize the published directory layout used by mounted map stores.

    Args:
        path: Decoded store location.
        root: Configured local storage directory.
        nested: Accept subdirectories of temporal archives.

    Returns:
        True for a file of a final version directory, never staging.
    """
    if not path.is_relative_to(root / "datasets"):
        return False
    parts = path.relative_to(root / "datasets").parts
    if len(parts) < 3 or (len(parts) != 3 and not nested) or ".." in parts:
        return False
    shard, key = parts[:2]
    return bool(
        re.fullmatch("[a-f0-9]{64}", key)
        and shard == key[:2]
    )


@dataclass(frozen=True, slots=True)
class LocalDataset:
    """An admitted group of files whose original relative names must stay together.

    Attributes:
        source: Original main file, geodatabase directory or archive descriptor.
        files: Paths relative to the main file's parent and scanner identities.
        key: Immutable directory name shared by all layers using this version.
        temporal: Whether the included SQLite catalog also declares observations.
    """

    source: Path
    files: tuple[tuple[Path, RasterSourceIdentity], ...]
    key: str
    temporal: bool

    @classmethod
    def from_asset(
        cls, mount: Path, asset: dict[str, Any], href: str
    ) -> "LocalDataset | None":
        """Recover an admitted set only for an asset belonging to it.

        Args:
            mount: Original read-only root.
            asset: Authoritative private Catalog asset.
            href: Original address of this member, including a sidecar download.

        Returns:
            The current version, or None for absent or malformed metadata.
        """
        record = asset.get(COPY_KEY)
        if not isinstance(record, dict) or not isinstance(record.get("source"), str):
            return None
        source = mounted_path(mount, record["source"])
        requested = mounted_path(mount, href)
        if source is None or requested is None:
            return None
        temporal = record.get("temporal") is True
        publication = asset.get("eolab:publication_id") if temporal else None
        if temporal and not (isinstance(publication, str) and publication):
            return None
        try:
            files = []
            for name, signature in record["files"]:
                if not isinstance(name, str) or "\x00" in name:
                    return None
                relative = Path(name)
                if not relative.parts or relative.is_absolute() or ".." in relative.parts:
                    return None
                identity = RasterSourceIdentity.from_catalog(signature)
                if (
                    any(type(n) is not int for n in identity.to_catalog())
                    or identity.size_bytes < 0
                ):
                    return None
                files.append((relative, identity))
        except (KeyError, TypeError, ValueError):
            return None
        members = {source.parent / name for name, _ in files}
        if not members or len(files) != len(members):
            return None
        if temporal and (len(members) != 2 or source not in members):
            return None
        if source not in members:
            if source.suffix.lower() != ".gdb" or not all(
                path.is_relative_to(source) for path in members
            ):
                return None
        if requested != source and requested not in members:
            return None
        address = json.dumps([record, publication], sort_keys=True).encode()
        return cls(source, tuple(files), hashlib.sha256(address).hexdigest(), temporal)

    @property
    def size_bytes(self) -> int:
        """Return the size of the files recorded directly at scan time."""
        return sum(identity.size_bytes for _, identity in self.files)

    def directory(self, root: Path) -> Path:
        """Return the final publication directory under the local storage root.

        Args:
            root: Dedicated local storage mount.

        Returns:
            The sharded version directory, whether or not it has been copied.
        """
        return root / "datasets" / self.key[:2] / self.key

    def published(self, root: Path) -> Path | None:
        """Select a complete, readable set or let the caller use the NAS.

        Args:
            root: Dedicated local storage mount.

        Returns:
            Local main path, or None if any admitted component is unavailable.
            Temporal readers check selected members of the copied index separately.
        """
        directory = self.directory(root)
        try:
            retain_local_copy(root, self.key)
            if directory.resolve(strict=True) != directory:
                return None
            for name, identity in self.files:
                path = directory / name
                status = path.lstat()
                if (
                    not stat.S_ISREG(status.st_mode)
                    or status.st_size != identity.size_bytes
                    or path.resolve(strict=True) != path
                ):
                    return None
                with path.open("rb", buffering=0):
                    pass
            return directory / self.source.name
        except (OSError, RuntimeError):
            return None

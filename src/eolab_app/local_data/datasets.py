"""Budget local copy space and stage complete datasets under the writer lock."""

import hashlib
import json
import os
import shutil
import sqlite3
import stat
import subprocess
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

from eolab_app.mounted_data import LocalDataset
from eolab_app.raster.source_identity import RasterSourceIdentity


@dataclass(frozen=True)
class CopyTotals:
    """Logical contents of one transfer, shared by all layers of the same version.

    Attributes:
        files: Number of admitted files including any indexed observations.
        size_bytes: Combined length of those files.
    """

    files: int
    size_bytes: int


@dataclass
class InsufficientCopySpace(Exception):
    """Defer a transfer that would leave too little free space on the local disk.

    Attributes:
        totals: Full dataset size and file count to report while waiting.
    """

    totals: CopyTotals


def disk_reserve_bytes(total_bytes: int) -> int:
    """Return the 5% free space target for the local copy worker.

    Args:
        total_bytes: Capacity of the destination filesystem.

    Returns:
        Bytes to leave free, rounded up to the next whole byte.
    """
    return (total_bytes + 19) // 20


def require_copy_space(
    root: Path, new_bytes: int, totals: CopyTotals, reclaim: Callable[[int], None]
) -> None:
    """Reclaim a shortfall only for a transfer that could fit on this disk.

    Args:
        root: Local filesystem protected by the shared writer lock.
        new_bytes: Bytes to transfer, excluding files reused by hard link.
        totals: Complete logical size and file count for queue progress.
        reclaim: Try to reach the required number of free bytes using older copies.

    Raises:
        InsufficientCopySpace: The transfer would use the disk reserve.
        OSError: Free space on the destination could not be read.
    """
    disk = shutil.disk_usage(root)
    needed = new_bytes + disk_reserve_bytes(disk.total)
    if needed <= disk.free:
        return
    if needed > disk.total:
        raise InsufficientCopySpace(totals)
    reclaim(needed)
    # Hard links, filesystem allocation and other writers affect actual space.
    if needed > shutil.disk_usage(root).free:
        raise InsufficientCopySpace(totals)


def require_directory(path: Path) -> None:
    """Create a single managed directory without traversing an existing link.

    Args:
        path: Child of a trusted local directory.

    Raises:
        OSError: The path cannot be created or is not a directory.
    """
    path.mkdir(exist_ok=True)
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise OSError("Invalid local directory")


def observation_paths(index: Path) -> list[Path]:
    """List distinct observation files without opening individual rasters.

    Args:
        index: Confined read-only producer catalog.

    Returns:
        Relative GeoTIFF paths including any archive subdirectories.

    Raises:
        ValueError: An index entry is not a confined GeoTIFF.
        sqlite3.Error: The published observation catalog is unavailable.
    """
    paths = []
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)) as db:
        for (name,) in db.execute("SELECT DISTINCT path FROM observations"):
            if not isinstance(name, str) or "\x00" in name:
                raise ValueError("Invalid observation name")
            path = Path(name)
            if (
                path.is_absolute() or ".." in path.parts
                or path.suffix.lower() not in {".tif", ".tiff"}
            ):
                raise ValueError("Invalid observation path")
            paths.append(path)
    return paths


def _source_identity(source: Path, directories: tuple[Path, ...]) -> RasterSourceIdentity:
    """Admit one transfer input from the configured scan folders.

    Args:
        source: Absolute original file address.
        directories: Allowed absolute folders on this worker's NAS.

    Returns:
        Identity used for sharing an immutable member across publications.

    Raises:
        OSError: A path is unavailable, outside the allowed roots or a link.
    """
    if (
        not any(source.is_relative_to(path) for path in directories)
        or source.resolve(strict=True) != source
    ):
        raise OSError("Invalid transfer source")
    status = source.lstat()
    if not stat.S_ISREG(status.st_mode):
        raise OSError("Invalid dataset member")
    return RasterSourceIdentity.from_status(status)


@contextmanager
def stage_dataset(
    version: LocalDataset,
    stage: Path,
    root: Path,
    directories: tuple[Path, ...],
    command: list[str],
    reclaim: Callable[[int], None],
    verify_reuse: Callable[[dict[str, os.stat_result]], set[str]],
) -> Iterator[tuple[CopyTotals, dict[Path, str | None]]]:
    """Prepare a dataset and release unreferenced objects if publication fails.

    The caller publishes the directory by renaming it under the writer lock.
    An eviction may remove the last earlier publication of a reused file while
    the transfer is still running. Only a verified link can then be removed.

    Args:
        version: Current Catalog publication.
        stage: Empty private directory on the local filesystem.
        root: Shared local volume protected by the writer lock.
        directories: Absolute allowed source directories.
        command: Worker rsync command including any bandwidth limit.
        reclaim: Try to reach the free-space target after reusing shared members.
        verify_reuse: Find object keys recorded by earlier publications.

    Yields:
        File and byte totals plus the exact published paths. New objects carry
        their keys. Reused links require existing ownership evidence.

    Raises:
        InsufficientCopySpace: The missing members would use the disk reserve.
        OSError: Storage is unsafe, unavailable or incomplete.
        ValueError: A source no longer matches its admission.
        sqlite3.Error: A temporal index cannot be read.
        subprocess.CalledProcessError: The transfer failed.
    """
    parent = version.source.parent
    files = dict(version.files)
    for name, identity in version.files:
        if _source_identity(parent / name, directories) != identity:
            raise ValueError("Source needs a new scan")
    if version.temporal:
        (index,) = (path for path in files if path != Path(version.source.name))
        for name in observation_paths(parent / index):
            files[name] = _source_identity(parent / name, directories)

    destination = version.directory(root)
    objects = root / "objects"
    require_directory(objects)
    missing = {}
    reused = {}
    members: dict[Path, str | None] = {}
    for name, identity in files.items():
        address = json.dumps([(parent / name).as_uri(), identity.to_catalog()])
        key = hashlib.sha256(address.encode()).hexdigest()
        published = destination / name
        shard = objects / key[:2]
        require_directory(shard)
        shared = shard / key
        try:
            status = shared.lstat()
        except FileNotFoundError:
            status = None
        if status and not stat.S_ISREG(status.st_mode):
            raise OSError("Invalid shared file")
        if status and status.st_size == identity.size_bytes:
            (stage / name).parent.mkdir(parents=True, exist_ok=True)
            os.link(shared, stage / name)
            reused[key] = status
        else:
            missing[name] = shared
        members[published] = key

    if reused:
        verified = verify_reuse(reused)
        for published, key in members.items():
            if key in reused and key not in verified:
                members[published] = None

    totals = CopyTotals(len(files), sum(identity.size_bytes for identity in files.values()))
    try:
        if missing:
            require_copy_space(root, sum(files[name].size_bytes for name in missing), totals, reclaim)
            subprocess.run(
                [*command, "--from0", "--files-from=-", "--", str(parent) + "/", str(stage)],
                input=b"".join(os.fsencode(name) + b"\0" for name in missing),
                check=True,
            )
        for name, shared in missing.items():
            path = stage / name
            status = path.lstat()
            if not stat.S_ISREG(status.st_mode) or status.st_size != files[name].size_bytes:
                raise OSError("Incomplete transfer")
            # A corrupt object can be replaced without changing any active file handle.
            shared.unlink(missing_ok=True)
            os.link(path, shared)
        yield totals, members
    finally:
        if stage.exists():
            for published, key in members.items():
                if key is None:
                    continue
                path = stage / published.relative_to(destination)
                shared = objects / key[:2] / key
                try:
                    info = path.lstat()
                    if (
                        info.st_nlink == 2 and stat.S_ISREG(info.st_mode)
                        and shared.resolve() == shared and shared.samefile(path)
                    ):
                        shared.unlink()
                except FileNotFoundError:
                    continue

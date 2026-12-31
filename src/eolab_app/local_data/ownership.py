"""Ownership records for local copies shared by independent EOLab deployments.

Each deployment records a claim on the versions it needs. A receipt identifies
the files the copier published for each version. Together these records tell
cleanup how much space it can recover and which files it can safely remove
when the last deployment releases its claim.
"""

import errno
import hashlib
import json
import os
import re
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from itertools import chain
from pathlib import Path
from uuid import UUID, uuid4

from eolab_app.local_data.datasets import CopyTotals, require_directory
from eolab_infrastructure.local_reads import receipt_directory

_KEY = re.compile("[a-f0-9]{64}")
_ReceiptRow = list[str | int | None]


def claim(root: Path, key: str, owner: UUID) -> Path:
    """Keep a version for this deployment until its own verified removal.

    Args:
        root: Shared local volume under the exclusive writer lock.
        key: Version from the private Catalog.
        owner: Persistent identity of this deployment's database.

    Returns:
        The directory holding the receipt and deployment claims.

    Raises:
        OSError: A managed directory or claim cannot be recorded safely.
    """
    directory = receipt_directory(root, key)
    for path in (directory.parent.parent, directory.parent, directory):
        require_directory(path)
    marker = directory / owner.hex
    try:
        marker.touch(exist_ok=False)
    except FileExistsError:
        if not stat.S_ISREG(marker.lstat().st_mode):
            raise OSError("Invalid local storage claim")
    return directory


def record_copy(
    root: Path, key: str, owner: UUID, files: dict[Path, str | None]
) -> None:
    """Record the published files and retain proven ownership of reused objects.

    Args:
        root: Dedicated managed volume under the writer lock.
        key: Version being published.
        owner: Deployment that completed this transfer.
        files: Final file paths mapped to the object keys this transfer created.

    Raises:
        OSError: An exact local file identity cannot be recorded.
    """
    directory = claim(root, key, owner)
    members = []
    reused: dict[tuple[int, int, int], _ReceiptRow] = {}
    for path, shared in files.items():
        info = path.lstat()
        member: _ReceiptRow = [
            path.relative_to(root).as_posix(), info.st_dev, info.st_ino, info.st_size, shared
        ]
        members.append(member)
        if shared is None and path.is_relative_to(root / "datasets"):
            reused[(info.st_dev, info.st_ino, info.st_size)] = member
    if reused:
        _retain_shared_keys(directory, reused)
    temporary = directory / (uuid4().hex + ".part")
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(members, stream)
    temporary.replace(directory / "files.json")


def _retain_shared_keys(
    directory: Path, reused: dict[tuple[int, int, int], _ReceiptRow]
) -> None:
    """Carry an object's key forward only from a worker receipt for the same file.

    A repair normally finds every key in its own prior receipt. A new version
    can also reuse hard links from earlier publications. An unrecorded object
    stays outside the set of files this worker can delete.

    Args:
        directory: Receipt directory for the new publication under the writer lock.
        reused: New receipt rows indexed by device, inode and length, updated in place.
    """
    previous = directory.parent.parent.glob("*/*/files.json")
    for receipt in chain((directory / "files.json",), previous):
        try:
            for _, device, inode, size, shared in json.loads(_receipt(receipt.parent)):
                identity = (device, inode, size)
                if identity in reused and shared and _KEY.fullmatch(shared):
                    reused.pop(identity)[4] = shared
                    if not reused:
                        return
        except (OSError, RuntimeError, TypeError, ValueError):
            continue


def _receipt(directory: Path) -> bytes:
    """Read the worker's private list without following links.

    Args:
        directory: Sharded receipt directory.

    Returns:
        The exact bytes used to bind an approved removal to its files.

    Raises:
        OSError: The receipt is missing, linked or unavailable.
    """
    path = directory / "files.json"
    if path.resolve(strict=True) != path or not stat.S_ISREG(path.lstat().st_mode):
        raise OSError("Invalid local receipt")
    return path.read_bytes()


def describe_copy(root: Path, key: str, owner: UUID) -> tuple[str, int, int]:
    """Estimate recoverable space without counting other deployments' files.

    Args:
        root: Shared volume.
        key: Current version being reviewed.
        owner: Deployment requesting review.

    Returns:
        Receipt digest, member count and reclaimable bytes. An empty digest
        means ownership was never established or can no longer be proved.
    """
    directory = receipt_directory(root, key)
    try:
        data = _receipt(directory)
        members = json.loads(data)
        names = {entry.name for entry in directory.iterdir()}
        if owner.hex not in names:
            return "", 0, 0
        size = 0
        if names == {"files.json", owner.hex}:
            for name, device, inode, length, shared in members:
                path = _member(root, key, name)
                status = path.lstat()
                if (status.st_dev, status.st_ino, status.st_size) != (device, inode, length):
                    return "", 0, 0
                if status.st_nlink == (2 if shared else 1):
                    size += length
        return hashlib.sha256(data).hexdigest(), len(members), size
    except (OSError, RuntimeError, TypeError, ValueError):
        return "", 0, 0


def _member(root: Path, key: str, name: str) -> Path:
    """Confine a receipt member to one immutable version.

    Args:
        root: Managed local root.
        key: Reviewed version digest.
        name: Relative path recorded by the transfer.

    Returns:
        The path inside this version, which may already have been removed.

    Raises:
        OSError: The entry escapes or follows a link.
    """
    path = root / name
    if (
        not _KEY.fullmatch(key) or ".." in path.parts or Path(name).is_absolute()
        or not (
            path == root / "geotiffs" / key[:2] / (key + ".tif")
            or path.is_relative_to(root / "datasets" / key[:2] / key)
        )
        or path.resolve() != path
    ):
        raise OSError("Unsafe local receipt path")
    return path


@contextmanager
def lock_copy(root: Path, key: str) -> Iterator["LockedCopy | None"]:
    """Exclude readers while deciding whether to release one managed copy.

    Args:
        root: Local volume protected by the shared writer lock.
        key: Catalog version digest.

    Yields:
        A copy locked until the context exits, or None if already removed.

    Raises:
        BlockingIOError: A reader still needs this publication.
        OSError: The receipt directory cannot be locked safely.
    """
    import fcntl

    if not _KEY.fullmatch(key):
        raise OSError("Invalid version")
    directory = receipt_directory(root, key)
    if directory.resolve() != directory:
        raise OSError("Unsafe local claim directory")
    try:
        descriptor = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        yield None
        return
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield LockedCopy(root, key)
    finally:
        os.close(descriptor)


@dataclass(frozen=True)
class LockedCopy:
    """An exclusively locked publication that may be released within its context.

    Attributes:
        root: Shared managed volume.
        key: Catalog version protected by the receipt lock.
    """

    root: Path
    key: str

    def release(self, owner: UUID, receipt: str) -> CopyTotals | None:
        """Release a claim and unlink only the last owner's verified files.

        The receipt is removed last so an interrupted removal can resume.

        Args:
            owner: Deployment giving up its claim.
            receipt: Digest of the exact local file list approved for removal.

        Returns:
            Actual counts removed or None if another deployment keeps the copy.

        Raises:
            OSError: The receipt or file ownership changed or deletion failed.
            ValueError: The receipt cannot be decoded.
        """
        root, key = self.root, self.key
        directory = receipt_directory(root, key)
        marker = directory / owner.hex
        names = {entry.name for entry in directory.iterdir()}
        if owner.hex not in names:
            return None
        data = _receipt(directory)
        if hashlib.sha256(data).hexdigest() != receipt:
            raise OSError("The reviewed copy changed")
        if names != {owner.hex, "files.json"}:
            marker.unlink()
            return None
        targets = []
        for name, device, inode, size, shared in json.loads(data):
            path = _member(root, key, name)
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if (
                not stat.S_ISREG(info.st_mode)
                or (info.st_dev, info.st_ino, info.st_size) != (device, inode, size)
            ):
                raise OSError("An owned file was replaced")
            obj = None
            if shared:
                if not _KEY.fullmatch(shared):
                    raise OSError("Invalid object key")
                obj = root / "objects" / shared[:2] / shared
                if obj.resolve() != obj:
                    raise OSError("Invalid shared object")
            targets.append((path, obj))

        count = freed = 0
        for path, obj in targets:
            if obj and path.stat().st_nlink == 2 and obj.exists() and obj.samefile(path):
                obj.unlink()
            info = path.lstat()
            path.unlink()
            count += 1
            if info.st_nlink == 1:
                freed += info.st_size
            parent = path.parent
            while parent.is_relative_to(root / "datasets" / key[:2] / key):
                try:
                    parent.rmdir()
                except OSError as error:
                    if error.errno != errno.ENOTEMPTY:
                        raise
                    break
                parent = parent.parent
        marker.unlink()
        (directory / "files.json").unlink()
        directory.rmdir()
        return CopyTotals(count, freed)

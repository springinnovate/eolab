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
from typing import Any
from uuid import UUID, uuid4

from eolab_app.local_data.datasets import CopyTotals, require_directory
from eolab_infrastructure.local_reads import receipt_directory

_KEY = re.compile("[a-f0-9]{64}")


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
    """Record the published files with their verified shared object keys.

    Args:
        root: Dedicated managed volume under the writer lock.
        key: Version being published.
        owner: Deployment that completed this transfer.
        files: Published paths mapped to newly created or verified object keys.

    Raises:
        OSError: An exact local file identity cannot be recorded.
    """
    directory = claim(root, key, owner)
    members = []
    for path, shared in files.items():
        info = path.lstat()
        members.append([
            path.relative_to(root).as_posix(), info.st_dev, info.st_ino, info.st_size, shared
        ])
    temporary = directory / (uuid4().hex + ".part")
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(members, stream)
    temporary.replace(directory / "files.json")


def verified_objects(
    root: Path, key: str, reused: dict[str, os.stat_result]
) -> set[str]:
    """Identify reused hard links with a worker receipt before evicting any copy.

    A repair normally finds all keys in its own receipt. A new version may
    reuse files from other publications, including one about to be evicted.

    Args:
        root: Shared volume protected by the writer lock.
        key: Version being staged.
        reused: Object keys and their file metadata at link time.

    Returns:
        Keys with a matching object name, device, inode and size. Unverified
        objects cannot be deleted when their publication is released.
    """
    directory = receipt_directory(root, key)
    previous = directory.parent.parent.glob("*/*/files.json")
    verified = set()
    for receipt in chain((directory / "files.json",), previous):
        try:
            for _, device, inode, size, shared in json.loads(_receipt(receipt.parent)):
                info = reused.get(shared)
                if info and (info.st_dev, info.st_ino, info.st_size) == (device, inode, size):
                    verified.add(shared)
                    if len(verified) == len(reused):
                        return verified
        except (OSError, RuntimeError, TypeError, ValueError):
            continue
    return verified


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


def _copy_claims(directory: Path) -> set[str]:
    """Identify the deployments claiming a copy without following links.

    Args:
        directory: Managed directory containing the receipt and owner markers.

    Returns:
        Deployment IDs recorded as regular claim files.

    Raises:
        OSError: A marker cannot be verified or an unrelated entry is present.
    """
    claims = set()
    for entry in directory.iterdir():
        if entry.name == "files.json":
            continue
        if not re.fullmatch("[0-9a-f]{32}", entry.name) or not stat.S_ISREG(entry.lstat().st_mode):
            raise OSError("Invalid local storage claim")
        claims.add(entry.name)
    return claims


def _exclusive_bytes(
    root: Path, key: str, members: list[list[Any]], shared_links: dict[str, tuple[int, int]] | None
) -> int:
    """Measure the verified file contents held by this publication alone.

    Args:
        root: Managed local volume.
        key: Version that must contain every recorded member.
        members: Private file records from the worker's receipt.
        shared_links: Optional output for objects with other publication links.
            Use it only after this call succeeds.

    Returns:
        Payload bytes without another publication or external hard link.

    Raises:
        OSError: A local file is unavailable, unsafe or has changed identity.
        TypeError: A member has an invalid field type.
        ValueError: A member is malformed.
    """
    size = 0
    for name, device, inode, length, shared in members:
        path = _member(root, key, name)
        status = path.lstat()
        if (
            not stat.S_ISREG(status.st_mode)
            or (status.st_dev, status.st_ino, status.st_size) != (device, inode, length)
            or (shared and not _KEY.fullmatch(shared))
        ):
            raise OSError("Local file does not match its receipt")
        if status.st_nlink == 1:
            # A previous removal may have unlinked the object before
            # losing write access to the remaining publication.
            size += length
        elif shared:
            obj = root / "objects" / shared[:2] / shared
            if obj.resolve() != obj or not obj.samefile(path):
                continue
            if status.st_nlink == 2:
                size += length
            elif shared_links is not None:
                # One link is the worker's object. Any other link
                # outside the plan, including staging, keeps it alive.
                shared_links[shared] = (status.st_nlink - 1, length)
    return size


def describe_copy(
    root: Path, key: str, owner: UUID, *, shared_links: dict[str, tuple[int, int]] | None = None
) -> tuple[str, int, int]:
    """Estimate recoverable space without counting other deployments' files.

    Args:
        root: Shared volume.
        key: Current version being reviewed.
        owner: Deployment requesting review.
        shared_links: For a group eviction, collect each verified object's
            publication link count and size. Ignore these if the receipt is invalid.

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
            size = _exclusive_bytes(root, key, members, shared_links)
        return hashlib.sha256(data).hexdigest(), len(members), size
    except (OSError, RuntimeError, TypeError, ValueError):
        return "", 0, 0


def orphaned_copies(root: Path, owner: UUID, protected: set[str]) -> dict[str, Any]:
    """List this site's managed copies without a current Catalog reference.

    Readers and peer deployments can still use these copies. This inventory
    needs no exclusive locks and never changes a claim or schedules cleanup.

    Args:
        root: Dedicated local volume.
        owner: Deployment whose Catalog was checked.
        protected: Versions in that Catalog or already awaiting ordinary cleanup.

    Returns:
        Local version summaries, the number of unverifiable records, and the
        bytes held exclusively by the whole list. Files linked across several
        listed copies can contribute to the total without belonging to one alone.

    Raises:
        OSError: The local volume or receipt tree cannot be read safely.
    """
    receipts = root / ".eolab-copies"
    if not root.is_dir() or root.resolve(strict=True) != root:
        raise OSError("Invalid local storage directory")
    try:
        mode = receipts.lstat().st_mode
    except FileNotFoundError:
        return {"copies": [], "unverified": 0, "exclusive_bytes": 0}
    if not stat.S_ISDIR(mode):
        raise OSError("Invalid local receipt directory")

    copies = []
    unverified = total = 0
    remaining: dict[str, int] = {}
    for shard in sorted(receipts.iterdir()):
        if not re.fullmatch("[0-9a-f]{2}", shard.name) or not stat.S_ISDIR(shard.lstat().st_mode):
            continue
        for directory in sorted(shard.iterdir()):
            key = directory.name
            if key in protected or not _KEY.fullmatch(key) or key[:2] != shard.name:
                continue
            try:
                if not stat.S_ISDIR(directory.lstat().st_mode):
                    continue
                claims = _copy_claims(directory)
                if owner.hex not in claims:
                    continue
                other_site = len(claims) > 1
                members = json.loads(_receipt(directory))
                if not isinstance(members, list) or not members:
                    raise ValueError("Invalid local receipt")
                links: dict[str, tuple[int, int]] = {}
                size = _exclusive_bytes(root, key, members, links)
                if len({Path(member[0]) for member in members}) != len(members):
                    raise ValueError("Duplicate local file")
                first = Path(members[0][0])
                standalone = first.parts[0] == "geotiffs"
                copies.append({
                    "version": key, "files": len(members), "other_site": other_site,
                    "location": first.as_posix() if standalone else f"datasets/{key[:2]}/{key}",
                    "example": None if standalone else first.name,
                    "size_bytes": sum(member[3] for member in members),
                    "exclusive_bytes": 0 if other_site else size,
                })
            except (OSError, RuntimeError, TypeError, ValueError):
                unverified += 1
                continue
            if not other_site:
                total += size
                for shared, (publications, length) in links.items():
                    remaining[shared] = remaining.get(shared, publications) - 1
                    if remaining[shared] == 0:
                        total += length
    return {"copies": copies, "unverified": unverified, "exclusive_bytes": total}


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

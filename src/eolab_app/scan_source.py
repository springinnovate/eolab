"""Validate the scan directories and check that the mounted share is readable."""

import json
import os
import stat
from pathlib import Path


def scan_directories_from_environment() -> tuple[Path, ...]:
    """Read the same relative directory list for discovery and copying.

    Returns:
        Configured scan directories in operator-supplied order.

    Raises:
        ValueError: If the setting is not a JSON list of nonempty strings.
    """
    paths = json.loads(os.environ["SCAN_PATHS_WITHIN_MOUNT"])
    if not isinstance(paths, list) or not all(
        isinstance(path, str) and path for path in paths
    ):
        raise ValueError("SCAN_PATHS_WITHIN_MOUNT must be a JSON array of paths")
    return tuple(Path(path) for path in paths)


def validate_check_file(check_file: str) -> None:
    """Reject check names that could refer outside the read-only mount.

    Args:
        check_file: Operator-supplied path relative to the mount.

    Raises:
        ValueError: If blank, absolute, ambiguous or containing traversal.
    """
    if (
        not check_file.strip()
        or not check_file.isprintable()
        or "\\" in check_file
        or ":" in check_file
        or any(part in {"", ".", ".."} for part in check_file.split("/"))
    ):
        raise ValueError(
            "SCAN_CHECK_FILE must be a relative file path within the scan mount. "
            "Use forward slashes between folders."
        )


def local_data_from_environment() -> Path | None:
    """Require disjoint absolute roots on both sides of the Compose bind mounts.

    Returns:
        The optional container path without touching either filesystem.

    Raises:
        ValueError: If configured for unsafe copying or without outage protection.
    """
    destination = os.environ.get("LOCAL_DATA_PATH")
    if not destination:
        return None
    validate_check_file(os.environ.get("SCAN_CHECK_FILE", ""))
    source = os.environ["SCAN_MOUNT_PATH"]
    for origin, target in (
        (source, destination),
        (
            os.environ.get("SCAN_HOST_PATH", source),
            os.environ.get("LOCAL_HOST_PATH", destination),
        ),
    ):
        scan, local = Path(origin), Path(target)
        if (
            not scan.is_absolute()
            or not local.is_absolute()
            or ".." in scan.parts
            or ".." in local.parts
            or scan.is_relative_to(local)
            or local.is_relative_to(scan)
        ):
            raise ValueError(
                "SCAN_MOUNT_PATH and LOCAL_DATA_PATH must be separate absolute paths"
            )
    return Path(destination)


def validate_scan_directories(
    mount: Path, relative_paths: tuple[Path, ...], *, check_filesystem: bool
) -> None:
    """Require distinct scan directories confined to the source mount.

    Args:
        mount: Absolute source mount.
        relative_paths: Configured directories below the mount.
        check_filesystem: Resolve links and require existing directories. A
            protected deployment defers these checks until it uses the share.

    Raises:
        ValueError: If a directory is invalid, overlaps another or escapes the mount.
        OSError: If the filesystem cannot resolve a directory.
    """
    if not mount.is_absolute():
        raise ValueError("SCAN_MOUNT_PATH must be an absolute path")
    if not relative_paths:
        raise ValueError("SCAN_PATHS_WITHIN_MOUNT must contain at least one path")
    if check_filesystem and not mount.is_dir():
        raise ValueError("SCAN_MOUNT_PATH must be an existing directory")
    root = mount.resolve(strict=True) if check_filesystem else mount
    directories: list[Path] = []
    for relative_path in relative_paths:
        if relative_path.is_absolute():
            raise ValueError("SCAN_PATHS_WITHIN_MOUNT paths must be relative")
        if ".." in relative_path.parts:
            raise ValueError("SCAN_PATHS_WITHIN_MOUNT paths must not contain '..'")
        directory = root / relative_path
        if check_filesystem:
            if not directory.is_dir():
                raise ValueError(
                    "SCAN_PATHS_WITHIN_MOUNT paths must identify existing directories"
                )
            directory = directory.resolve(strict=True)
        if not directory.is_relative_to(root):
            raise ValueError(
                "SCAN_PATHS_WITHIN_MOUNT paths must remain within the mount"
            )
        if directory in directories:
            raise ValueError("SCAN_PATHS_WITHIN_MOUNT paths must not be duplicated")
        if any(
            directory in other.parents or other in directory.parents
            for other in directories
        ):
            raise ValueError("SCAN_PATHS_WITHIN_MOUNT paths must not overlap")
        directories.append(directory)


def verify_scan_source(
    mount: Path,
    relative_paths: tuple[Path, ...],
    *,
    check_file: str,
) -> None:
    """Read the configured file and verify the scan folders before cleanup.

    Args:
        mount: Read-only source root.
        relative_paths: Configured directories to check on the live mount.
        check_file: Validated path relative to the mount. An empty file is valid.

    Raises:
        OSError: If a check fails. The public error omits private paths and
            underlying filesystem details.
    """
    try:
        path = mount.resolve(strict=True) / check_file
        if path.resolve(strict=True) != path or not stat.S_ISREG(path.lstat().st_mode):
            raise ValueError("Expected a regular file without symbolic links")
        # Test read access without loading the dataset. EOF is valid for a marker.
        with path.open("rb", buffering=0) as stream:
            stream.read(1)
        validate_scan_directories(mount, relative_paths, check_filesystem=True)
    except (OSError, RuntimeError, ValueError) as error:
        raise OSError(
            "Cannot verify the Catalog source. Check that the share is mounted "
            "and the check file and scan folders are readable, then scan again."
        ) from error

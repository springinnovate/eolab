"""Validate the configured scan directories and identify the mounted share."""

import stat
from pathlib import Path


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
    expected_id: str,
    check_file: str,
) -> None:
    """Require every configured share check before scanning or removing data.

    Args:
        mount: Read-only source root.
        relative_paths: Configured directories to check on the live mount.
        expected_id: Expected contents of the share marker, or empty to skip it.
        check_file: Validated mount-relative file to read, or empty to skip it.

    Raises:
        OSError: If a check fails. The public error omits the source ID, private
            file path, mount path and underlying filesystem details.
    """
    try:
        if check_file:
            path = mount.resolve(strict=True) / check_file
            if path.resolve(strict=True) != path or not stat.S_ISREG(
                path.lstat().st_mode
            ):
                raise ValueError("Expected a regular file without symbolic links")
            # A cached directory entry alone cannot establish read access.
            with path.open("rb", buffering=0) as stream:
                stream.read(1)
        if expected_id:
            marker = mount / ".eolab-storage-id"
            if not stat.S_ISREG(marker.lstat().st_mode):
                raise ValueError("Expected a regular source marker")
            expected = expected_id.encode("ascii")
            with marker.open("rb") as stream:
                # Allow LF or CRLF and read one extra byte to reject a prefix.
                value = stream.read(len(expected) + 3)
            if value not in (expected, expected + b"\n", expected + b"\r\n"):
                raise ValueError("Unexpected source marker")
        validate_scan_directories(mount, relative_paths, check_filesystem=True)
    except (OSError, RuntimeError, ValueError) as error:
        raise OSError(
            "Cannot verify the Catalog source. Check the mounted share, the "
            "configured files and the scan folders, then scan again."
        ) from error

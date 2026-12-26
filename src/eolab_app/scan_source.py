"""Validate the scan directories and check that the mounted share is readable."""

import stat
from pathlib import Path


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

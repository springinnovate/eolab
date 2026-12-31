"""Shared locks that protect local dataset versions during reads.

A request or calculation may open several files from the same version at
different times. Within a ``local_reads`` scope, selecting a managed copy
acquires a shared lock on its receipt directory. Cleanup needs an exclusive
lock on that directory, so the files remain available until the scope ends.
"""

import os
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from pathlib import Path
from threading import Lock

_READS: ContextVar["LocalReads | None"] = ContextVar("local_reads", default=None)


class LocalReads:
    """Hold one shared directory lock per selected version across threaded reads."""

    def __init__(self) -> None:
        """Start an empty set of locks for one operation."""
        self._lock = Lock()
        self._held: set[Path] = set()
        self._versions: set[str] = set()
        self._files = ExitStack()
        self._closed = False

    def hold(self, path: Path) -> None:
        """Remember a version lookup and lock its copy if one exists.

        Args:
            path: Private receipt directory for the version.

        Raises:
            OSError: The lock would block or cannot be acquired.
        """
        with self._lock:
            if self._closed:
                raise OSError("The local read has ended")
            self._versions.add(path.name)
            if path in self._held:
                return
            if os.name != "posix":
                if path.exists():
                    raise OSError("Local storage requires shared directory locks")
                return
            try:
                descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            except FileNotFoundError:
                # Publications without a receipt cannot be removed.
                return
            import fcntl

            try:
                fcntl.flock(descriptor, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError:
                os.close(descriptor)
                raise
            self._files.callback(os.close, descriptor)
            self._held.add(path)

    @property
    def versions(self) -> tuple[str, ...]:
        """Return distinct version keys looked up, including local cache misses."""
        with self._lock:
            return tuple(self._versions)

    def close(self) -> None:
        """Release every lock after the operation and its native work finish."""
        with self._lock:
            self._closed = True
            self._files.close()


@contextmanager
def local_reads() -> Iterator[LocalReads]:
    """Retain selected files for one download, render or native operation.

    Yields:
        A scope tracking version lookups and locks across the reader threads.
    """
    reads = LocalReads()
    token = _READS.set(reads)
    try:
        yield reads
    finally:
        _READS.reset(token)
        reads.close()


def receipt_directory(root: Path, key: str) -> Path:
    """Locate the ownership record outside the published file namespace.

    Args:
        root: Dedicated shared volume.
        key: Scanner-derived version digest.

    Returns:
        Sharded directory used to coordinate readers and cleanup.
    """
    return root / ".eolab-copies" / key[:2] / key


def retain_local_copy(root: Path, key: str) -> None:
    """Acquire a read lock before selecting a removable copy in an operation.

    Args:
        root: Dedicated shared volume.
        key: Version being resolved.

    Raises:
        OSError: The version is being retired or cannot be locked.
    """
    if reads := _READS.get():
        reads.hold(receipt_directory(root, key))

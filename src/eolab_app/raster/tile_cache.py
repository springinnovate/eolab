"""Reuse compressed numerical tiles across processes after source authorization."""

from collections.abc import Iterator
from contextlib import contextmanager
import hashlib
import json
import logging
from pathlib import Path
import sqlite3
import time
import zlib

from rasterio.windows import Window

LOGGER = logging.getLogger(__name__)


class RasterTileCache:
    """Read and publish complete numerical tiles for a single calculation identity.

    A hit refreshes recency, never the original expiry. Separate worker processes
    may finish the same miss independently. SQLite serializes the short writes
    without holding a lock while a caller reads source pixels or calculates.
    """

    def __init__(
        self, db: sqlite3.Connection, identity: object, capacity: int, ttl_seconds: int
    ) -> None:
        """Bind the cache to the authorized inputs and numerical grid.

        Args:
            db: Worker-owned database shared by all calculation identities.
            identity: JSON data identifying the inputs, grid and calculation rules.
            capacity: Maximum number of completed tiles across all identities.
            ttl_seconds: Lifetime of a tile from publication.
        """
        self.db = db
        self.prefix = hashlib.sha256(
            json.dumps(identity, sort_keys=True, allow_nan=False).encode()
        ).hexdigest()
        self.capacity = capacity
        self.ttl_seconds = ttl_seconds
        # Let a worker record a hit while others are fetching tiles. Two
        # first-time openers can race to switch the same file into WAL mode.
        try:
            db.execute("PRAGMA journal_mode=WAL")
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                raise
        # A power failure can lose recent entries in this disposable cache.
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute(
            "CREATE TABLE IF NOT EXISTS tiles (key TEXT PRIMARY KEY, "
            "expires REAL NOT NULL, used INTEGER NOT NULL, data BLOB NOT NULL)"
        )
        db.execute("CREATE INDEX IF NOT EXISTS recent ON tiles(used)")
        db.execute("CREATE INDEX IF NOT EXISTS expiry ON tiles(expires)")

    def _key(self, window: Window) -> str:
        """Return a tile address on the calculation's fixed pixel lattice.

        Args:
            window: Integral global pixel offsets and actual edge dimensions.

        Returns:
            Persistent key independent of the caller and selected viewport.
        """
        return self.prefix + ":" + ",".join(str(int(n)) for n in window.flatten())

    def read(self, window: Window, size: int) -> bytes | None:
        """Read a complete tile, treating expired or unreadable entries as misses.

        Args:
            window: Integral tile address on the fixed grid.
            size: Expected uncompressed bytes for this shape and band layout.

        Returns:
            Numerical bytes or None when the caller needs to calculate the tile.
        """
        try:
            with self.db:
                row = self.db.execute(
                    "UPDATE tiles SET used=? WHERE key=? AND expires>? RETURNING data",
                    (time.time_ns(), self._key(window), time.time()),
                ).fetchone()
            if row:
                data = zlib.decompress(row[0])
                if len(data) == size:
                    return data
        except (sqlite3.Error, zlib.error):
            LOGGER.warning("Could not read a cached raster tile.", exc_info=True)
        return None

    def write(self, window: Window, data: bytes) -> None:
        """Publish a complete tile and evict expired then least-recently-used tiles.

        Args:
            window: Integral tile address on the fixed grid.
            data: Numerical bytes, without request, job or file metadata.
        """
        packed = zlib.compress(data, level=1)
        try:
            with self.db:
                now = time.time()
                self.db.execute("DELETE FROM tiles WHERE expires<=?", (now,))
                self.db.execute(
                    "INSERT OR REPLACE INTO tiles VALUES (?,?,?,?)",
                    (self._key(window), now + self.ttl_seconds, time.time_ns(), packed),
                )
                self.db.execute(
                    "DELETE FROM tiles WHERE rowid IN (SELECT rowid FROM tiles "
                    "ORDER BY used DESC, rowid DESC LIMIT -1 OFFSET ?)",
                    (self.capacity,),
                )
        except sqlite3.Error:
            LOGGER.warning("Could not retain a calculated raster tile.", exc_info=True)


@contextmanager
def open_tile_cache(
    path: Path | None, identity: object | None, capacity: int, ttl_seconds: int
) -> Iterator[RasterTileCache | None]:
    """Open the worker's optional numerical cache for one authorized calculation.

    Args:
        path: Private database supplied by worker composition, or None to disable.
        identity: JSON calculation identity, or None for non-reusable work.
        capacity: Maximum retained tile count across calculations.
        ttl_seconds: Lifetime from tile publication, independent of job expiry.

    Yields:
        An attempt-local connection, or None to run without caching.
    """
    db = None
    cache = None
    try:
        if (
            path is not None
            and identity is not None
            and capacity > 0
            and ttl_seconds > 0
        ):
            try:
                db = sqlite3.connect(path, timeout=0.25)
                cache = RasterTileCache(db, identity, capacity, ttl_seconds)
            except sqlite3.Error:
                LOGGER.warning("Raster tile cache unavailable.", exc_info=True)
        yield cache
    finally:
        if db is not None:
            db.close()

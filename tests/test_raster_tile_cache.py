"""Check numerical tile retention across independent worker connections."""

from contextlib import closing
from pathlib import Path
import sqlite3
from unittest.mock import patch

from rasterio.windows import Window

from eolab_app.raster.tile_cache import open_tile_cache


def test_tile_capacity_expiry_and_recovery(tmp_path: Path) -> None:
    """Share exact addresses, evict the least recent and expire even hot tiles.

    Args:
        tmp_path: Isolated worker cache volume.
    """
    path = tmp_path / "tiles.sqlite"
    west, east = Window(-512, 0, 512, 512), Window(0, 0, 512, 512)
    with (
        patch("eolab_app.raster.tile_cache.time.time", return_value=1) as now,
        open_tile_cache(path, ["one"], 2, 30) as first,
        open_tile_cache(path, ["one"], 2, 30) as second,
        open_tile_cache(path, ["other"], 2, 30) as other,
    ):
        first.write(west, b"abc")
        first.write(east, b"def")
        assert other.read(west, 3) is None
        assert second.read(Window(-512, 0, 256, 512), 3) is None
        now.return_value = 29
        # Another worker can still be retrieving a tile when this one records a hit.
        with closing(sqlite3.connect(path)) as reader:
            reader.execute("BEGIN")
            reader.execute("SELECT data FROM tiles").fetchone()
            assert second.read(west, 3) == b"abc"
        other.write(west, b"ghi")
        assert first.read(east, 3) is None
        assert first.read(west, 3) == b"abc"
        now.return_value = 31
        assert first.read(west, 3) is None
        assert other.read(west, 3) == b"ghi"
        first.write(west, b"new")
        assert second.read(west, 3) == b"new"
        assert second.read(west, 4) is None

    with open_tile_cache(tmp_path, ["one"], 2, 30) as unavailable:
        assert unavailable is None

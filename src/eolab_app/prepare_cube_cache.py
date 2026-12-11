"""Build or clear an administrator-selected variable's range summaries in its data cube."""

import argparse
from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import zlib

import numpy as np
from numpy.typing import NDArray
import rasterio
import yaml

from eolab_app.catalog.temporal import ArchiveDescription, confined_path
from eolab_app.cube_range_cache import add_exact_term, tile_windows
from eolab_app.raster.errors import RasterFeatureError
from eolab_app.raster.source_contract import read_native_raster_window
from eolab_app.raster.temporal import TemporalObservation, TemporalRasterDataset
from eolab_app.raster.temporal_source import read_archive_observations

TABLES = {
    "eolab_range_variables": "variable TEXT PRIMARY KEY, width INTEGER, height INTEGER",
    "eolab_range_times": "variable TEXT, time INTEGER, position INTEGER, PRIMARY KEY(variable,time)",
    "eolab_range_prefix": "variable TEXT, y INTEGER, x INTEGER, stop INTEGER, counts BLOB, sums BLOB, PRIMARY KEY(variable,y,x,stop)",
    "eolab_range_extrema": "variable TEXT, y INTEGER, x INTEGER, stop INTEGER, span INTEGER, low BLOB, high BLOB, PRIMARY KEY(variable,y,x,stop,span)",
}


def _pack(values: NDArray, dtype: str) -> bytes:
    """Encode a tile's numeric planes in portable, compressed row-major order.

    Args:
        values: Numeric tile or stack of floating-point expansion parts.
        dtype: Little-endian storage type.

    Returns:
        Compressed bytes suitable for an SQLite BLOB.
    """
    return zlib.compress(np.asarray(values, dtype=dtype).tobytes(), level=1)


def _create_tables(db: sqlite3.Connection) -> None:
    """Create the four range-cache tables in a staging file or cube index.

    Args:
        db: Administrator-owned database being prepared for publication.
    """
    for name, columns in TABLES.items():
        db.execute(f"CREATE TABLE IF NOT EXISTS {name} ({columns}) WITHOUT ROWID")


def _build_tiles(
    db: sqlite3.Connection, variable: str, observations: tuple[TemporalObservation, ...]
) -> None:
    """Write prefixes and aligned min/max blocks, reading each native source tile once.

    Args:
        db: Private staging database.
        variable: Cube variable being prepared.
        observations: Confined observations, ordered from oldest to newest.

    Raises:
        FloatingPointError: A cumulative value exceeds the float64 exponent range.
        rasterio.errors.RasterioError: An observation cannot be read.
    """
    with TemporalRasterDataset(observations[0]) as first:
        width, height = first.width, first.height
    db.execute(
        "INSERT INTO eolab_range_variables VALUES (?,?,?)", (variable, width, height)
    )
    db.executemany(
        "INSERT INTO eolab_range_times VALUES (?,?,?)",
        (
            (variable, int(obs.time.timestamp()), pos)
            for pos, obs in enumerate(observations, 1)
        ),
    )
    for window in tile_windows(width, height):
        shape = (int(window.height), int(window.width))
        counts = np.zeros(shape, dtype="<u8")
        parts: list[NDArray[np.float64]] = []
        pending: dict[int, tuple[NDArray, NDArray]] = {}
        for stop, obs in enumerate(observations, 1):
            with TemporalRasterDataset(obs) as src:
                sample = read_native_raster_window(src, window)
            valid = ~np.ma.getmaskarray(sample)
            counts += valid
            numeric = np.where(valid, sample.data, 0)
            if numeric.dtype.kind in "iu" and numeric.dtype.itemsize == 8:
                # Both halves fit losslessly in a binary64 value.
                parts = add_exact_term(parts, (numeric >> 32).astype("float64") * 2**32)
                parts = add_exact_term(parts, (numeric & 0xFFFFFFFF).astype("float64"))
            else:
                parts = add_exact_term(parts, numeric.astype("float64"))
            key = (variable, int(window.row_off), int(window.col_off), stop)
            db.execute(
                "INSERT INTO eolab_range_prefix VALUES (?,?,?,?,?,?)",
                (*key, _pack(counts, "<u8"), _pack(np.stack(parts), "<f8")),
            )
            low = high = np.where(valid, numeric, np.nan).astype("float64")
            span = 1
            while True:
                db.execute(
                    "INSERT INTO eolab_range_extrema VALUES (?,?,?,?,?,?,?)",
                    (
                        *key,
                        span,
                        _pack(low, "<f8"),
                        None if span == 1 else _pack(high, "<f8"),
                    ),
                )
                if span not in pending:
                    pending[span] = (low, high)
                    break
                left_low, left_high = pending.pop(span)
                low, high = np.fmin(left_low, low), np.fmax(left_high, high)
                span *= 2


def _invalidate_on_index_changes(db: sqlite3.Connection) -> None:
    """Withdraw published summaries when the producer changes its observation index.

    Args:
        db: Writable producer catalog. Its observations contract may be a table
            or a view joining coverage and publication state.
    """
    dependencies: set[str] = set()

    def record_read(
        action: int,
        table: str | None,
        column: str | None,
        database: str | None,
        view: str | None,
    ) -> int:
        """Record tables SQLite consults to resolve the published observations view.

        Args:
            action: SQLite authorizer operation.
            table: Target table or view.
            column: Column being accessed, if applicable.
            database: Database that owns the target.
            view: Enclosing view or trigger.

        Returns:
            SQLITE_OK to leave ordinary read access unchanged.
        """
        if action == sqlite3.SQLITE_READ and table and database == "main":
            dependencies.add(table)
        return sqlite3.SQLITE_OK

    db.set_authorizer(record_read)
    try:
        db.execute("SELECT * FROM observations LIMIT 0")
    finally:
        db.set_authorizer(None)
    tables = {
        row[0]
        for row in db.execute("SELECT name FROM main.sqlite_schema WHERE type='table'")
    }
    for table in sorted(dependencies & tables):
        identifier = table.replace('"', '""')
        columns = {
            row[1] for row in db.execute(f'PRAGMA main.table_info("{identifier}")')
        }
        for action, affected in (
            ("INSERT", "NEW.variable"),
            ("DELETE", "OLD.variable"),
            ("UPDATE", "OLD.variable,NEW.variable"),
        ):
            predicate = (
                f" WHERE variable IN ({affected})" if "variable" in columns else ""
            )
            db.execute(
                f'CREATE TRIGGER IF NOT EXISTS "eolab_range_{identifier}_{action}" AFTER {action} ON "{identifier}" '
                f"BEGIN DELETE FROM eolab_range_variables{predicate}; END"
            )


def prepare_range_cache(descriptor: Path, variable: str, *, clear: bool = False) -> int:
    """Atomically publish one complete variable cache, or invalidate it before source updates.

    Args:
        descriptor: Existing cube dataset.yaml on a writable operator mount.
        variable: Variable identifier from its observation index.
        clear: Remove this variable's summaries.

    Returns:
        Number of observations prepared, or zero after clearing.

    Raises:
        ValueError: The descriptor, variable or native data is invalid.
        OSError: The cube index or staging area cannot be accessed.
        sqlite3.Error: SQLite cannot read or atomically publish the cache.
    """
    descriptor = descriptor.resolve(strict=True)
    description = ArchiveDescription.model_validate(
        yaml.safe_load(descriptor.read_text(encoding="utf-8"))
    )
    root = descriptor.parent
    catalog = confined_path(root, description.source.catalog).resolve(strict=True)
    with (
        TemporaryDirectory(dir=root, prefix=".range-build-") as scratch,
        closing(sqlite3.connect(catalog)) as db,
    ):
        observations = () if clear else read_archive_observations(root, db, variable)
        if not clear and not observations:
            raise ValueError(f"No observations for variable {variable!r}.")
        if not clear:
            staged = Path(scratch) / "prepared.sqlite"
            with closing(sqlite3.connect(staged)) as prepared, prepared:
                _create_tables(prepared)
                _build_tiles(prepared, variable, observations)
            db.execute("ATTACH DATABASE ? AS prepared", (str(staged),))
        with db:
            db.execute("BEGIN IMMEDIATE")
            _create_tables(db)
            for table in TABLES:
                db.execute(f"DELETE FROM {table} WHERE variable=?", (variable,))
                if not clear:
                    db.execute(f"INSERT INTO {table} SELECT * FROM prepared.{table}")
            _invalidate_on_index_changes(db)
        if not clear:
            db.execute("DETACH DATABASE prepared")
    return 0 if clear else len(observations)


def main() -> None:
    """Build or clear the specified cube variable's cache; exit with an operator-readable error."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("build", "clear"))
    parser.add_argument("descriptor", type=Path)
    parser.add_argument("variable")
    args = parser.parse_args()
    try:
        count = prepare_range_cache(
            args.descriptor, args.variable, clear=args.action == "clear"
        )
    except (
        ValueError,
        OSError,
        sqlite3.Error,
        FloatingPointError,
        RasterFeatureError,
        yaml.YAMLError,
    ) as error:
        parser.exit(1, f"{error}\n")
    print(
        f"Prepared {count} observations for {args.variable}."
        if count
        else f"Cleared the cache for {args.variable}."
    )


if __name__ == "__main__":
    main()

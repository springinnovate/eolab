"""Real raster tests for the full-resolution clip operation and native limits."""

import asyncio
from dataclasses import replace
import hashlib
import json
from multiprocessing import get_context
from multiprocessing.connection import wait
from multiprocessing.process import BaseProcess
from pathlib import Path
import time
import tracemalloc
from unittest.mock import Mock

from affine import Affine
import numpy
import pytest
import rasterio
from rasterio.features import geometry_mask
from rasterio.transform import from_origin
from pydantic import ValidationError
from shapely.geometry import box, mapping

from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    run_bounded_process,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.attribute_filter import VectorFilter
from eolab_app.processing.clip_models import (
    ClipArea,
    ClipInputs,
    ClipPolygonGroup,
    ClipPolygonGroupMember,
    ClipSpec,
)
from eolab_app.processing import raster_clip
from eolab_app.processing.raster_clip import create_clip
from catalog_selection_support import write_selection
from raster_clip_support import LIMITS, make_spec
from raster_source_support import SOURCE
from raster_fixture_support import write_source


@pytest.mark.parametrize(
    "extra",
    [
        {},
        {
            "selectedBounds": {"west": 0, "south": 1, "east": 2, "north": 3},
            "temporaryAoiId": "a" * 32,
        },
        {"sourcePath": "/secret.tif"},
        {"url": "https://example.org/file.tif"},
        {
            "wholeRaster": True,
            "selectedBounds": {"west": 0, "south": 1, "east": 2, "north": 3},
        },
        {"selectedBounds": {"west": 170, "south": 0, "east": -170, "north": 1}},
    ],
)
def test_plan_rejects_implicit_whole_arbitrary_sources_and_ambiguous_area(
    extra: dict,
) -> None:
    """Keep the public boundary explicit and confined.

    Args:
        extra: Invalid or ambiguous request fields.
    """
    with pytest.raises(ValidationError):
        ClipInputs(**SOURCE, **extra)


@pytest.mark.parametrize(
    "bounds",
    [None, (0.03, 3.1, 6.8, 9.98), (0.64, 3.60, 6.40, 9.36)],
)
def test_clip_preserves_native_grid_values_zero_metadata_and_cog(
    tmp_path: Path,
    bounds: tuple[float, float, float, float] | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Compare every exported pixel and validity value against the original grid.

    Args:
        tmp_path: Isolated source and attempt directories.
        bounds: Whole source, partial edge blocks, or a block-aligned crop.
        monkeypatch: Observe the order and extents of native pixel reads.
    """
    values = numpy.arange(720 * 720, dtype="int32").reshape(720, 720) - 100
    values[10:20, 10:20] = -9999
    values[100:120, 100:120] = 0
    path = write_source(tmp_path / "input.tif", values, nodata=-9999)
    area = (
        ClipArea(kind="wholeRaster", bounds=None)
        if bounds is None
        else ClipArea(kind="bounds", bounds=bounds)
    )
    spec = make_spec(path, area)
    spec = ClipSpec.model_validate_json(spec.model_dump_json(by_alias=True))
    attempt = tmp_path / "attempt"
    attempt.mkdir()
    reads = Mock(wraps=raster_clip.read_native_raster_block)
    monkeypatch.setattr(raster_clip, "read_native_raster_block", reads)
    artifact = create_clip(path, spec, attempt, LIMITS)
    with rasterio.open(path) as original:
        window = rasterio.windows.Window(*spec.grid.window)
        expected_reads = [
            block
            for _, block in original.block_windows(1)
            if rasterio.windows.intersect(block, window)
        ]
        assert [call.args[1] for call in reads.call_args_list] == expected_reads
    progress = json.loads((attempt / "progress.json").read_text())
    assert progress["completedBlocks"] == progress["totalBlocks"] == len(expected_reads)
    with rasterio.open(attempt / "result.tif") as result:
        assert result.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert result.overviews(1)
        assert result.dtypes == ("int32",)
        assert result.nodata == -9999
        assert result.scales == (2,)
        assert result.offsets == (-1,)
        assert result.units == ("m",)
        assert result.descriptions == ("Risk value",)
        assert "STATISTICS_MINIMUM" not in result.tags(1)
        assert tuple(result.transform)[:6] == spec.grid.transform
        data = result.read(1, masked=True)
        col, row, width, height = spec.grid.window
        if bounds is None:
            assert (col, row, height, width) == (0, 0, *values.shape)
            with rasterio.open(path) as original:
                assert result.transform == original.transform
                assert numpy.array_equal(result.read_masks(1), original.read_masks(1))
        expected = values[row : row + height, col : col + width]
        expected_mask = expected == -9999
        if bounds is not None:
            expected_mask |= geometry_mask(
                [mapping(box(*bounds))],
                out_shape=result.shape,
                transform=result.transform,
                all_touched=True,
            )
        assert numpy.array_equal(numpy.ma.getmaskarray(data), expected_mask)
        assert numpy.array_equal(data.data[~data.mask], expected[~data.mask])
        assert numpy.count_nonzero((data.data == 0) & ~data.mask) >= 400
        assert data.count() == artifact.valid_pixels
    provenance = json.loads((attempt / "provenance.json").read_text())
    assert provenance["source"] == SOURCE
    assert str(tmp_path) not in json.dumps(provenance)
    assert (
        artifact.sha256
        == hashlib.sha256((attempt / "result.tif").read_bytes()).hexdigest()
    )
    assert not list(attempt.glob("*.msk"))
    assert not (attempt / "window.tif").exists()


def test_clip_starts_reading_before_allocating_all_source_block_indexes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Start reading a sparse 65,536-block source with bounded coordinate storage.

    Args:
        tmp_path: Isolated sparse source and attempt directory.
        monkeypatch: Stop at the first native read to avoid encoding a large COG.
    """
    path = tmp_path / "sparse.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=4096,
        height=4096,
        count=1,
        dtype="uint8",
        tiled=True,
        blockxsize=16,
        blockysize=16,
        SPARSE_OK=True,
        transform=from_origin(0, 10, 0.001, 0.001),
        crs="EPSG:4326",
    ):
        pass
    spec = make_spec(path, ClipArea(kind="wholeRaster", bounds=None))

    def measure_first_read(*_args: object) -> None:
        """Measure live reader allocations before unwinding this clip attempt."""
        snapshot = tracemalloc.take_snapshot().filter_traces(
            [tracemalloc.Filter(True, "*source_contract.py")]
        )
        assert sum(stat.size for stat in snapshot.statistics("filename")) < 256 * 1024
        raise InterruptedError

    read = Mock(side_effect=measure_first_read)
    monkeypatch.setattr(raster_clip, "read_native_raster_block", read)
    tracemalloc.start()
    try:
        with pytest.raises(InterruptedError):
            create_clip(path, spec, tmp_path, LIMITS)
        assert read.call_count == 1
    finally:
        tracemalloc.stop()


@pytest.mark.parametrize("group_sources", [False, True])
def test_polygon_union_holes_and_nodata_free_zero_are_masked_exactly(
    tmp_path: Path,
    group_sources: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Mask polygon exteriors/holes while retaining valid zeros without a sentinel.

    Args:
        tmp_path: Isolated test storage.
        group_sources: Read the overlapping features from separate source layers.
        monkeypatch: Record real source-data reads for the sparse selection.
    """
    path = write_source(tmp_path / "zero.tif", numpy.zeros((260, 100), dtype="uint8"))
    polygon = {
        "type": "Polygon",
        "coordinates": [
            [[0.1, 9.1], [0.9, 9.1], [0.9, 9.9], [0.1, 9.9], [0.1, 9.1]],
            [[0.3, 9.3], [0.7, 9.3], [0.7, 9.7], [0.3, 9.7], [0.3, 9.3]],
        ],
    }
    # A separate overlapping polygon fills only part of the hole.
    overlap = {
        "type": "MultiPolygon",
        "coordinates": [[[[0.5, 9.5], [0.8, 9.5], [0.8, 9.8], [0.5, 9.8], [0.5, 9.5]]]],
    }
    distant = mapping(box(0.12, 7.61, 0.25, 7.76))
    if group_sources:
        omitted = {
            "type": "Polygon",
            "coordinates": [
                [[0.34, 9.34], [0.44, 9.34], [0.44, 9.44], [0.34, 9.44], [0.34, 9.34]]
            ],
        }
        outside = {
            "type": "Polygon",
            "coordinates": [
                [[2.0, 9.1], [2.9, 9.1], [2.9, 9.9], [2.0, 9.9], [2.0, 9.1]]
            ],
        }
        sources = (
            write_selection(tmp_path / "boundary.gpkg", [polygon, distant]),
            write_selection(
                tmp_path / "overlap.gpkg",
                [overlap, omitted],
                values=[1, 0],
                candidate=VectorFilter.model_validate(
                    {
                        "enabled": True,
                        "match": "all",
                        "rules": [{"field": "selected", "operator": "eq", "value": 1}],
                    }
                ),
            ),
            write_selection(tmp_path / "outside.gpkg", [outside]),
            write_selection(tmp_path / "empty.gpkg", []),
        )
        area = ClipArea(
            kind="polygonGroup",
            bounds=(0.1, 7.61, 2.9, 9.9),
            polygonGroup=ClipPolygonGroup(
                kind="polygonGroup",
                name="Selected basins",
                members=tuple(
                    ClipPolygonGroupMember(
                        label=source.path.stem, selection=source.selection
                    )
                    for source in sources
                ),
            ),
            resolvedGroup=sources,
        )
    else:
        selected = write_selection(
            tmp_path / "selected.gpkg", [polygon, overlap, distant]
        )
        area = ClipArea(
            kind="catalogSelection",
            bounds=(0.1, 7.61, 0.9, 9.9),
            catalogSelection=selected.selection,
            resolved=selected,
        )
    spec = make_spec(path, area)
    attempt = tmp_path / "attempt"
    attempt.mkdir()
    reads = Mock(wraps=raster_clip.read_native_raster_block)
    monkeypatch.setattr(raster_clip, "read_native_raster_block", reads)
    artifact = create_clip(path, spec, attempt, LIMITS)
    geometries = [polygon, overlap, distant]
    with rasterio.open(path) as original:
        covered = geometry_mask(
            geometries,
            original.shape,
            original.transform,
            invert=True,
            all_touched=True,
        )
        expected_reads = [
            block
            for _, block in original.block_windows(1)
            if covered[block.toslices()].any()
        ]
    assert 0 < len(expected_reads) < spec.grid.nativeBlocks
    assert [call.args[1] for call in reads.call_args_list] == expected_reads
    with rasterio.open(attempt / "result.tif") as result:
        expected = geometry_mask(
            geometries,
            result.shape,
            result.transform,
            invert=True,
            all_touched=True,
        )
        assert numpy.array_equal(result.read_masks(1) > 0, expected)
        assert result.nodata is None
        assert result.read(1, masked=True).count() == artifact.valid_pixels
        assert numpy.all(result.read(1) == 0)
        assert 0 < artifact.valid_pixels < result.width * result.height
    if group_sources:
        provenance = json.loads((attempt / "provenance.json").read_text())
        assert (
            ClipPolygonGroup.model_validate(provenance["area"]["polygonGroup"])
            == area.polygonGroup
        )
        assert str(tmp_path) not in json.dumps(provenance)


@pytest.mark.parametrize(
    "transform,crs,bounds",
    [
        (Affine(0.01, 0.002, 0, 0.001, -0.01, 10), "EPSG:4326", (0.1, 9.2, 0.8, 9.8)),
        (from_origin(0, 1_000_000, 1000, 1000), "EPSG:3857", (0.1, 8.3, 0.5, 8.7)),
    ],
)
def test_rotated_and_projected_clips_keep_source_affine(
    tmp_path: Path, transform: Affine, crs: str, bounds: tuple
) -> None:
    """A native clip never silently warps or coarsens a source grid.

    Args:
        tmp_path: Isolated test storage.
        transform: Rotated or projected affine.
        crs: Source CRS.
        bounds: WGS 84 selection intersecting the source.
    """
    path = write_source(
        tmp_path / "grid.tif",
        numpy.ones((100, 100), dtype="float32"),
        transform=transform,
        crs=crs,
    )
    spec = make_spec(path, ClipArea(kind="bounds", bounds=bounds))
    attempt = tmp_path / "attempt"
    attempt.mkdir()
    create_clip(path, spec, attempt, LIMITS)
    with rasterio.open(attempt / "result.tif") as result:
        assert result.crs == rasterio.crs.CRS.from_string(crs)
        assert result.transform.a == transform.a
        assert result.transform.b == transform.b
        assert result.transform.d == transform.d
        assert result.transform.e == transform.e


def test_clips_reject_outside_empty_stale_and_excessive_work(tmp_path: Path) -> None:
    """Boundary failures produce explicit reasons and never a downloadable result.

    Args:
        tmp_path: Isolated test storage.
    """
    path = write_source(
        tmp_path / "empty.tif", numpy.full((100, 100), -9999, dtype="int16"), -9999
    )
    with pytest.raises(ProcessingError) as outside:
        make_spec(path, ClipArea(kind="bounds", bounds=(20, 20, 21, 21)))
    assert outside.value.code == "no_overlap"
    area = ClipArea(kind="bounds", bounds=(0.1, 9.1, 0.9, 9.9))
    spec = make_spec(path, area)
    attempt = tmp_path / "attempt"
    attempt.mkdir()
    with pytest.raises(ProcessingError) as empty:
        create_clip(path, spec, attempt, LIMITS)
    assert empty.value.code == "no_valid_data"
    assert not (attempt / "result.tif").exists()


def _slow_writer(queue: object, path: Path) -> None:
    """Simulate native work whose late side effect must be prevented.

    Args:
        queue: Supervisor result queue.
        path: Side-effect marker.
    """
    time.sleep(2)
    path.write_text("late")
    queue.put("finished")


def test_supervisor_stops_native_work_on_deadline_and_cancellation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A timed-out or cancelled child cannot keep writing after capacity returns.

    Args:
        tmp_path: Isolated late-side-effect markers.
        monkeypatch: Observe real process exit before the supervisor closes its handle.
    """
    process_type = get_context("spawn").Process
    close = process_type.close
    exits: list[bool] = []

    def observe_exit(process: BaseProcess) -> None:
        """Record whether the child has exited before releasing its handle.

        Args:
            process: Spawned child being closed by the supervisor.
        """
        exits.append(bool(wait([process.sentinel], timeout=0)))
        close(process)

    monkeypatch.setattr(process_type, "close", observe_exit)

    async def exercise() -> None:
        """Exercise both caller cancellation and the hard deadline."""
        with pytest.raises(ProcessDeadlineError):
            await run_bounded_process(_slow_writer, (tmp_path / "deadline",), 0.01)
        assert exits == [True]
        task = asyncio.create_task(
            run_bounded_process(_slow_writer, (tmp_path / "cancelled",), 10)
        )
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert exits == [True, True]
        assert not list(tmp_path.iterdir())

    asyncio.run(exercise())

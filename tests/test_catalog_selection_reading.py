"""Direct-source reading preserves established exact numeric grid semantics."""

from contextlib import closing
from pathlib import Path
import json
import math
from multiprocessing import get_context
import sys
from unittest.mock import patch

from affine import Affine
import numpy as np
import pytest
import rasterio
from rasterio.features import geometry_mask
from rasterio.transform import from_origin
from rasterio.windows import Window, transform as window_transform
from shapely.geometry import Polygon, box, mapping
from shapely import constrained_delaunay_triangles, get_parts, union_all
from shapely.geometry import shape

from eolab_app.bounded_vector import (
    PolygonRasterizer,
    native_polygon_features,
    pixels_inside_area,
    polygon_features,
    selection_summary,
    wgs84_bbox_for_grid,
)
from eolab_app.catalog_selection import (
    ResolvedCatalogSelection,
    SelectionUnavailableError,
)
from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.ground_area import PixelAreaCalculator
import eolab_app.processing.ground_area as ground_area
from eolab_app.raster.bounded_window import selected_raster_area_for_wgs84_polygons
from eolab_app.vector.filters import VectorFilter
from catalog_selection_support import owned_polygon_area, write_selection
from raster_fixture_support import write_source


@pytest.mark.skipif(sys.platform != "linux", reason="Linux address-space contract")
def test_selection_memory_limit_is_scoped_to_the_operation() -> None:
    """A vector read cannot lower a reused worker's later operation limits."""
    import resource
    from eolab_app.bounded_vector import _limit_memory

    original = resource.getrlimit(resource.RLIMIT_AS)
    try:
        for fail in (False, True):
            try:
                with _limit_memory():
                    soft, hard = resource.getrlimit(resource.RLIMIT_AS)
                    assert 0 <= soft <= 2 * 1024**3
                    assert hard == original[1]
                    if fail:
                        raise RuntimeError("Simulated native failure")
            except RuntimeError:
                pass
            assert resource.getrlimit(resource.RLIMIT_AS) == original
        resource.setrlimit(resource.RLIMIT_AS, (1024**3, original[1]))
        with _limit_memory():
            assert resource.getrlimit(resource.RLIMIT_AS) == (1024**3, original[1])
        assert resource.getrlimit(resource.RLIMIT_AS) == (1024**3, original[1])
    finally:
        resource.setrlimit(resource.RLIMIT_AS, original)


@pytest.mark.filterwarnings("ignore::PendingDeprecationWarning")
def test_large_selection_reaches_all_numeric_consumers(
    tmp_path: Path,
) -> None:
    """Compare 850 polygons in isolation from subsequent process-memory tests.

    The complete geometry oracle intentionally allocates what the
    streaming implementation avoids. Native allocators can retain that memory,
    affecting Linux child high-water RSS and legitimate worker recycling later.

    Args:
        tmp_path: Isolated mounted vectors, rasters, and operation outputs.
    """
    process = get_context("spawn").Process(
        target=_check_large_selection_numeric_consumers, args=(tmp_path,)
    )
    process.start()
    try:
        process.join(180)
        assert not process.is_alive(), "Large-selection comparison exceeded 180 seconds"
        assert process.exitcode == 0, "Large-selection comparison failed in its child"
    finally:
        if process.is_alive():
            process.kill()
            process.join()
        process.close()


def _check_large_selection_numeric_consumers(tmp_path: Path) -> None:
    """Exercise every numeric consumer against complete fixture geometry.

    Args:
        tmp_path: Isolated mounted vectors, rasters, and operation outputs.

    Raises:
        AssertionError: If exact masks, values, or persistence contracts differ.
    """
    import warnings

    warnings.filterwarnings("ignore", category=PendingDeprecationWarning)
    from eolab_app.processing.clip_models import ClipArea, ClipSpec, RasterClipLimits
    from eolab_app.processing.raster_clip import plan_clip, create_clip
    from eolab_app.processing.raster_aggregate import (
        calculate_raster_statistics_for_area,
    )
    from eolab_app.raster.models import CatalogRasterRequest
    from eolab_app.raster.source_identity import RasterSourceIdentity
    from eolab_app.raster.statistics import read_raster_statistics
    from eolab_app.raster.paired_statistics import read_raster_paired_statistics
    from eolab_app.sampling_area import CatalogSelectionSamplingArea
    from raster_aggregate_support import make_spec
    from raster_source_support import SOURCE

    geometries = []
    for index in range(850):
        x, y = index % 34 + 0.5, index // 34 + 0.5
        ring = [
            (x + 0.42 * math.cos(angle), y + 0.42 * math.sin(angle))
            for angle in np.linspace(0, 2 * math.pi, 256, endpoint=False)
        ]
        geometries.append(mapping(Polygon(ring)))
    resolved = write_selection(tmp_path / "large.gpkg", geometries)
    summary = selection_summary(resolved)
    assert summary["matched"] == summary["total"] == 850
    print(f"large selection: {summary}")
    assert len(resolved.selection.model_dump_json()) < 1024
    values = np.arange(68 * 50, dtype="int16").reshape(50, 68)
    path = write_source(
        tmp_path / "source.tif", values, transform=from_origin(0, 25, 0.5, 0.5)
    )
    with rasterio.open(path) as dataset:
        original = selected_raster_area_for_wgs84_polygons(
            dataset, tuple(geometries), 500000
        )
        masks = {
            touched: geometry_mask(
                original.projected_geometries,
                out_shape=values.shape,
                transform=dataset.transform,
                all_touched=touched,
                invert=True,
            )
            for touched in (False, True)
        }
    area = CatalogSelectionSamplingArea(resolved)
    single = read_raster_statistics(path, area)
    expected = values[masks[True]]
    assert single.valid_sample_count == expected.size
    assert single.sample_minimum == expected.min()
    assert single.sample_maximum == expected.max()
    width = math.ceil((int(expected.max()) - int(expected.min()) + 1) / 64)
    counts = np.bincount((expected.astype(int) - expected.min()) // width)
    assert single.histogram.integer_bin_width == width
    assert single.histogram.counts == counts.tolist()
    paired = read_raster_paired_statistics(path, path, None, catalog_selection=area)
    import eolab_app.raster.paired_statistics as paired_reader

    def complete_geometry_mask(
        dataset: rasterio.io.DatasetReader, *unused: object
    ) -> object:
        """Return the complete-geometry mask on the same paired reference grid.

        Args:
            dataset: The existing paired reader's open reference source.
            unused: Descriptor and cancellation arguments unused by the oracle.

        Returns:
            The complete precise projected polygon selection.
        """
        return selected_raster_area_for_wgs84_polygons(
            dataset, tuple(geometries), 500000
        )

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(
            paired_reader,
            "selected_raster_area_for_catalog_selection",
            complete_geometry_mask,
        )
        baseline_paired = read_raster_paired_statistics(
            path, path, None, catalog_selection=area
        )
    assert paired == baseline_paired

    native_area = AggregateArea(
        kind="catalogSelection",
        bounds=summary["bbox"],
        catalogSelection=resolved.selection,
        resolved=resolved,
    )
    spec = make_spec(path, ["count(a)", "sum(a)"], native_area)
    assert "geometries" not in json.loads(spec.model_dump_json())["area"]
    spec = spec.model_copy(
        update={"area": spec.area.model_copy(update={"resolved": resolved})}
    )
    output = tmp_path / "summary"
    output.mkdir()
    artifact = calculate_raster_statistics_for_area(
        path, spec, output, RasterAggregateLimits()
    )
    assert float(artifact.rows[0]["value"]) == np.count_nonzero(masks[False])
    assert float(artifact.rows[1]["value"]) == values[masks[False]].sum()

    clip_area = ClipArea(
        kind="catalogSelection",
        bounds=summary["bbox"],
        catalogSelection=resolved.selection,
        resolved=resolved,
    )
    signature = tuple(RasterSourceIdentity.read(path).to_catalog())
    limits = RasterClipLimits()
    clip_spec = ClipSpec(
        source=CatalogRasterRequest(**SOURCE),
        sourceSignature=signature,
        area=clip_area,
        grid=plan_clip(path, clip_area, limits),
    )
    output = tmp_path / "clip"
    output.mkdir()
    create_clip(path, clip_spec, output, limits)
    with rasterio.open(output / "result.tif") as result:
        assert np.array_equal(result.read_masks(1) > 0, masks[True])
        assert np.array_equal(result.read(1)[masks[True]], values[masks[True]])

    with rasterio.open(path) as dataset:
        direct = PixelAreaCalculator(dataset, native_area, RasterAggregateLimits())
        expected = np.zeros(values.shape)
        # Disjoint input polygons can be summed in upload-sized groups.
        for start in range(0, len(geometries), 250):
            baseline = PixelAreaCalculator(
                dataset,
                owned_polygon_area(geometries[start : start + 250]),
                RasterAggregateLimits(),
            )
            expected[baseline.window.toslices()] += baseline.calculate_hectares(
                baseline.window
            )
        np.testing.assert_allclose(
            direct.calculate_hectares(direct.window),
            expected[direct.window.toslices()],
            rtol=1e-11,
            atol=1e-7,
        )


@pytest.mark.parametrize("crs", ["EPSG:4326", "EPSG:3857", "EPSG:6933"])
def test_dateline_candidates_fall_back_without_losing_polygons(
    tmp_path: Path, crs: str
) -> None:
    """Canonical-edge windows never prune features after wrapped corner transforms.

    Args:
        tmp_path: Isolated native vector file.
        crs: A supported separable raster projection.
    """
    from rasterio.warp import transform

    resolved = write_selection(
        tmp_path / "dateline.gpkg",
        [mapping(box(179, -1, 180, 1)), mapping(box(-180, -1, -179, 1))],
    )
    xs, ys = transform("EPSG:4326", crs, [179, 180], [1, 0])
    affine = from_origin(xs[0], ys[0], xs[1] - xs[0], abs(ys[0] - ys[1]))
    bbox = wgs84_bbox_for_grid(crs, affine, (2, 2))
    assert bbox is None
    with native_polygon_features(resolved, bbox) as (_, features):
        assert len(list(features)) == 2


@pytest.mark.parametrize("crs,expected", [("EPSG:4326", 1), ("EPSG:3857", 2)])
def test_grid_query_preserves_boundary_features(
    tmp_path: Path, crs: str, expected: int
) -> None:
    """Use padded bounds only for layers whose edges are in WGS84 degrees.

    Args:
        tmp_path: Isolated vector source.
        crs: Coordinate system of the original polygons.
        expected: Candidate count after applying any safe spatial filter.
    """
    polygons = [mapping(box(1, 2, 3, 4)), mapping(box(6, 7, 8, 9))]
    resolved = write_selection(tmp_path / "bounds.gpkg", polygons, crs=crs)
    bbox = wgs84_bbox_for_grid("EPSG:4326", from_origin(1.5, 3.5, 0.5, 0.5), (2, 2))
    assert bbox == (
        math.nextafter(1, -math.inf),
        math.nextafter(2, -math.inf),
        math.nextafter(3, math.inf),
        math.nextafter(4, math.inf),
    )
    with native_polygon_features(resolved, bbox) as (_, features):
        assert len(list(features)) == expected
    outside = from_origin(-180.5, 3.5, 0.5, 0.5)
    assert wgs84_bbox_for_grid("EPSG:4326", outside, (2, 2)) is None


def test_cancelled_selection_stops_the_original_source_stream(tmp_path: Path) -> None:
    """A disconnected analysis cannot continue scanning selected source features.

    Args:
        tmp_path: Isolated native vector source.
    """
    from eolab_app.raster.read_cancellation import RasterReadCancelled

    resolved = write_selection(tmp_path / "cancel.gpkg", [mapping(box(0, 0, 1, 1))])
    with pytest.raises(RasterReadCancelled):
        selection_summary(resolved, lambda: True)


@pytest.fixture(scope="module")
def mask_inputs(
    tmp_path_factory: pytest.TempPathFactory, crs: str, affine: Affine
) -> tuple[Path, ResolvedCatalogSelection, tuple[Polygon, ...]]:
    """Prepare a polygon layer and grid for both pixel inclusion rules.

    Args:
        tmp_path_factory: Allocates a separate directory per raster grid.
        crs: Raster coordinate reference system.
        affine: Pixel-to-map transform, including any rotation.

    Returns:
        Original raster path, immutable catalog selection and complete polygons.
    """
    directory = tmp_path_factory.mktemp("selection-grid")
    polygons = (
        Polygon(
            [(0.5, 1), (6, 1), (6, 7), (0.5, 7), (0.5, 1)],
            [[(2, 2), (2, 5), (4, 5), (4, 2), (2, 2)]],
        ),
        box(3, 3, 7, 6),
        box(-4, 2, -2, 4),
    )
    resolved = write_selection(
        directory / "selection.gpkg", [mapping(polygon) for polygon in polygons]
    )
    path = write_source(
        directory / "raster.tif",
        np.ones((32, 32), dtype="int16"),
        transform=affine,
        crs=crs,
    )
    return path, resolved, polygons


@pytest.mark.parametrize("all_touched", [False, True])
@pytest.mark.parametrize(
    "crs,affine",
    [
        ("EPSG:4326", from_origin(0, 8, 0.25, 0.25)),
        ("EPSG:3857", from_origin(0, 900000, 28000, 28000)),
        ("EPSG:6933", from_origin(0, 1000000, 24000, 31000)),
        ("EPSG:4326", Affine(0.25, 0.02, 0, 0.02, -0.25, 8)),
    ],
    scope="module",
)
def test_streamed_masks_match_complete_exact_geometry(
    mask_inputs: tuple[Path, ResolvedCatalogSelection, tuple[Polygon, ...]],
    all_touched: bool,
) -> None:
    """Verify inclusion and exclusion masks for both polygon source types.

    Args:
        mask_inputs: Original raster, catalog selection and full polygon geometry.
        all_touched: Whether any polygon contact includes a pixel.
    """
    path, resolved, polygons = mask_inputs
    with (
        rasterio.open(path) as dataset,
        closing(PolygonRasterizer(dataset, resolved, 500000)) as direct,
        closing(
            PolygonRasterizer(
                dataset, resolved, 500000, max_retained_polygon_bytes=128 * 1024**2
            )
        ) as retained,
    ):
        original = selected_raster_area_for_wgs84_polygons(
            dataset, tuple(mapping(polygon) for polygon in polygons), 500000
        )
        assert retained.source_window == direct.source_window
        assert direct.source_window == original.source_window
        for tile in [Window(0, 0, 32, 32), Window(8, 8, 8, 8), Window(24, 24, 8, 8)]:
            shape = (int(tile.height), int(tile.width))
            transform = window_transform(tile, dataset.transform)
            # Use Rasterio's exclusion mask as an independent inclusion reference.
            outside = geometry_mask(
                original.projected_geometries,
                out_shape=shape,
                transform=transform,
                all_touched=all_touched,
            )
            expected = ~outside
            for mask_source in (direct, retained, original.projected_geometries):
                inside = pixels_inside_area(
                    mask_source,
                    out_shape=shape,
                    transform=transform,
                    all_touched=all_touched,
                )
                assert inside.dtype == np.bool_
                np.testing.assert_array_equal(inside, expected)


@pytest.mark.parametrize(
    "crs,affine",
    [
        ("EPSG:4326", from_origin(0, 8, 0.5, 0.5)),
        ("EPSG:3857", from_origin(0, 900000, 56000, 56000)),
        ("EPSG:6933", from_origin(0, 1000000, 48000, 62000)),
        ("EPSG:4326", Affine(0.5, 0.02, 0, 0.02, -0.5, 8)),
    ],
)
def test_fractional_union_matches_owned_polygon_area(
    tmp_path: Path,
    crs: str,
    affine: Affine,
) -> None:
    """Native cells retain fractional union, hole and overlap behavior per tile."""
    geometries = [
        mapping(
            Polygon(
                [(1, 1), (6, 1), (6, 7), (1, 7), (1, 1)],
                [[(2, 2), (2, 5), (4, 5), (4, 2), (2, 2)]],
            )
        ),
        mapping(box(3, 3, 7, 6)),
    ]
    resolved = write_selection(tmp_path / "selection.gpkg", geometries)
    bounds = selection_summary(resolved)["bbox"]
    path = write_source(
        tmp_path / "raster.tif",
        np.ones((16, 16), dtype="int16"),
        transform=affine,
        crs=crs,
    )
    # Triangulation represents the same union and holes with supported simple polygons.
    reference = owned_polygon_area(
        [
            mapping(part)
            for part in get_parts(
                constrained_delaunay_triangles(
                    union_all([shape(geometry) for geometry in geometries])
                )
            )
        ]
    )
    new = AggregateArea(
        kind="catalogSelection",
        bounds=bounds,
        catalogSelection=resolved.selection,
        resolved=resolved,
    )
    with (
        patch.object(
            ground_area,
            "project_polygons_to_crs",
            wraps=ground_area.project_polygons_to_crs,
        ) as project,
        rasterio.open(path) as dataset,
    ):
        baseline = PixelAreaCalculator(dataset, reference, RasterAggregateLimits())
        direct = PixelAreaCalculator(dataset, new, RasterAggregateLimits())
        assert direct.window == baseline.window
        for y in range(
            int(direct.window.row_off),
            int(direct.window.row_off + direct.window.height),
            4,
        ):
            for x in range(
                int(direct.window.col_off),
                int(direct.window.col_off + direct.window.width),
                4,
            ):
                tile = Window(
                    x,
                    y,
                    min(4, direct.window.col_off + direct.window.width - x),
                    min(4, direct.window.row_off + direct.window.height - y),
                )
                np.testing.assert_allclose(
                    direct.calculate_hectares(tile),
                    baseline.calculate_hectares(tile),
                    rtol=1e-12,
                    atol=1e-7,
                )
        assert sum(len(call.args[2]) for call in project.call_args_list) == len(
            geometries
        )


def test_predicate_and_spatial_candidates(tmp_path: Path) -> None:
    """Native pruning keeps exact selected values without file-mutation checks.

    Args:
        tmp_path: Isolated source directory.
    """
    candidate = VectorFilter(
        rules=[{"field": "selected", "operator": "eq", "value": 6060007000}]
    )
    resolved = write_selection(
        tmp_path / "selection.gpkg",
        [mapping(box(i, 0, i + 0.5, 0.5)) for i in range(4)],
        values=[6060007000, 2, 6060007000, 2],
        candidate=candidate,
    )
    assert selection_summary(resolved)["matched"] == 2
    with polygon_features(resolved, (1.9, -1, 2.9, 1)) as features:
        assert len(list(features)) == 1
    resolved.path.unlink()
    with pytest.raises(SelectionUnavailableError, match="could not be read"):
        selection_summary(resolved)

"""Compare the original features and raster cells used for four polygon origins."""

import asyncio
from collections.abc import AsyncIterator
from hashlib import sha256
import json
from pathlib import Path
from unittest.mock import AsyncMock, patch

import fiona
import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box, mapping

from catalog_selection_support import FixtureCatalog
from raster_fixture_support import write_source
from raster_source_support import LocalReadSlots
from tests.test_raster_source_access import FileAuthority, PRIVATE
from eolab_app.bounded_vector import resolve_vector_file_selection
from eolab_app.catalog_selection import (
    ArtifactVectorSelection, CapturedVectorSelection, CatalogSelection, ResolvedCatalogSelection, UploadedSelection, VectorFilter,
)
from eolab_app.feature_intersection import match_features
from eolab_app.polygon_areas import PolygonAreaReference, PolygonSummaryInput
from eolab_app.processing.clip_models import ClipArea
from eolab_app.processing.raster_clip import create_clip
from eolab_app.processing.vector_inputs import write_captured_vector_input
from raster_clip_support import LIMITS, make_spec
from eolab_app.raster.categorical_statistics import read_raster_categorical_statistics
from eolab_app.raster.statistics import read_raster_statistics
from eolab_app.sampling_area import CatalogSelectionSamplingArea, PolygonInputSamplingArea
from eolab_app.vector.artifact_sources import ArtifactVectorSourceResolver
from eolab_app.vector.models import ResolvedVectorSource
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector_uploads import VectorUploadStore


@pytest.mark.parametrize("origin", ["drawing", "catalog", "upload", "runArtifact"])
def test_lasso_uses_whole_original_polygons_for_the_raster(tmp_path: Path, origin: str) -> None:
    """Select two disjoint polygons with a thin lasso and check every contributing cell.

    Args:
        tmp_path: Directory for source data, private uploads and the immutable result fixture.
        origin: Browser source type used to authorize the two original features.
    """
    raster = write_source(tmp_path / "cells.tif", np.arange(1, 25, dtype="uint8").reshape(4, 6),
                          transform=from_origin(0, 4, 1, 1))
    polygons = [mapping(box(.1, .1, 1.9, 1.9)), mapping(box(2.1, 2.1, 3.9, 3.9)), mapping(box(4.1, .1, 5.9, 1.9))]
    predicate = VectorFilter(lasso=mapping(box(.5, .7, 5.5, .9)))
    expected = [13, 14, 17, 18, 19, 20, 23, 24]

    def check_pixels(area: CatalogSelectionSamplingArea | PolygonInputSamplingArea, resolved: ResolvedCatalogSelection) -> None:
        """Check the numerical histogram and the individual category of every included cell.

        Args:
            area: Selected original file features or selected drawing polygons.
            resolved: The same original membership read for a Processing download.
        """
        stats = read_raster_statistics(raster, area)
        assert stats.valid_sample_count == sum(stats.histogram.counts) == len(expected)
        assert (stats.sample_minimum, stats.sample_maximum) == (expected[0], expected[-1])
        categories = tuple(range(1, 25))
        measured = read_raster_categorical_statistics(raster, area, category_values=categories)
        assert [value for value, hectares in zip(categories, measured.categorical_distribution.areas_hectares, strict=True)
                if hectares > 0] == expected
        clip_area = ClipArea(kind="catalogSelection", bounds=(.1, .1, 5.9, 1.9),
                             catalogSelection=resolved.selection, resolved=resolved)
        create_clip(raster, make_spec(raster, clip_area), tmp_path, LIMITS)
        with rasterio.open(tmp_path / "result.tif") as downloaded:
            pixels = downloaded.read(1, masked=True)
            assert pixels.compressed().tolist() == expected
            with rasterio.open(raster) as original:
                for row, column in np.ndindex(pixels.shape):
                    source_row, source_column = original.index(*downloaded.xy(row, column))
                    value = 1 + source_row * 6 + source_column
                    assert bool(pixels.mask[row, column]) == (value not in expected)

    if origin == "drawing":
        original = PolygonSummaryInput(polygons=polygons)
        ids = sorted(match_features(original.polygons, {}, predicate).ids)
        assert ids == [0, 2]
        selected = PolygonSummaryInput(polygons=[original.polygons[index] for index in ids])
        document = {"type": "FeatureCollection", "name": "Survey", "features": [
            {"type": "Feature", "id": str(index), "geometry": polygons[index], "properties": {"name": str(index), "note": ""}}
            for index in ids
        ]}
        path = tmp_path / "captured.gpkg"
        write_captured_vector_input(path, document)
        reference = {"id": "a" * 32, "sha256": sha256(json.dumps(document).encode()).hexdigest()}
        selection = CapturedVectorSelection(kind="capturedVector", reference=reference, layerName="features", filter={})
        check_pixels(PolygonInputSamplingArea(PolygonAreaReference(id="a" * 32, sha256=selected.geometry_hash()), selected),
                     resolve_vector_file_selection(path, selection))
        return

    path = tmp_path / "original.gpkg"
    with fiona.open(path, "w", driver="GPKG", layer="polygons", crs="EPSG:4326",
                    schema={"geometry": "Polygon", "properties": {"name": "str"}}) as collection:
        for name, geometry in zip(("west", "omitted", "east"), polygons, strict=True):
            collection.write({"geometry": geometry, "properties": {"name": name}})
    catalog = FixtureCatalog(ResolvedVectorSource("mounted", "geopackage", path, "data", "polygons"))
    slots = LocalReadSlots(1)
    uploads = VectorUploadStore(tmp_path / "uploads", None)
    authority = FileAuthority(path, "application/geopackage+sqlite3")
    results = ArtifactVectorSourceResolver(authority.files(), slots)
    reader = VectorSamplingService(catalog, catalog, uploads=uploads, artifact_sources=lambda: results)

    async def file_bytes() -> AsyncIterator[bytes]:
        """Yield the fixture through the upload admission boundary."""
        yield path.read_bytes()

    async def read_original() -> None:
        """Hold the source authorization while applying the real lasso and raster readers."""
        owner = "owner"
        if origin == "upload":
            owner = "a" * 64
            uploads.initialize()
            upload = await uploads.create(owner, "Polygons", file_bytes(), slots=slots)
            selection = UploadedSelection(uploadId=upload.id, layerName="polygons", filter=predicate)
        elif origin == "runArtifact":
            selection = ArtifactVectorSelection(**PRIVATE, layerName="polygons", filter=predicate)
        else:
            selection = CatalogSelection(collectionId="eolab-mounted-vectors", itemId="original", assetKey="data",
                                         layerName="polygons", filter=predicate)
        with patch.object(reader, "compare_layers", AsyncMock(side_effect=match_features)):
            async with reader.open_selection(selection, owner) as resolved:
                assert sorted(resolved.matches.ids) == [1, 3]
                check_pixels(CatalogSelectionSamplingArea(resolved), resolved)

    asyncio.run(read_original())

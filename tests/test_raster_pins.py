"""Exercise pin ownership, original numeric data and publication rollback."""

import asyncio
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import time
from unittest.mock import AsyncMock, MagicMock, Mock

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
import numpy as np
from pydantic import ValidationError
import pytest
import rasterio
from rasterio.transform import from_origin

from eolab_app.catalog.folder_access import RULES_KEY
from eolab_app.catalog.raster_pins import RasterPinCatalog
from eolab_app.catalog.rule_cache import CatalogRuleCache
from eolab_app.raster.publication import pinned_raster_source
from eolab_app.raster.source_access import RasterReadSource, RasterSourceAccess
from eolab_app.raster.source_models import (
    PinnedRasterReference,
    TemporalVariableMetadata,
)
from eolab_app.raster.temporal import TemporalObservation
from eolab_app.routes.browser_identity import PROCESSING_COOKIE
from eolab_app.routes.raster_pins import (
    HeatPin,
    ObservationPin,
    SummaryPin,
    capture_pin,
    create_raster_pin_router,
)
from eolab_app.routes.saved_maps import write_reviewed_map
from eolab_app.routes.shared_map_access import SharedMapAccess
from eolab_app.saved_maps.models import SavedMapError
from eolab_app.saved_maps.sharing import MapPublicationRequest
from eolab_app.source_files import SourceFileError
from eolab_jobs_protocol.catalog import CatalogUse
from raster_source_support import LocalReadSlots

COOKIE = "a" * 64
OWNER = hashlib.sha256(COOKIE.encode()).hexdigest()
SOURCE = {
    "collectionId": "eolab-temporal-datasets",
    "itemId": "rain",
    "variable": "precip",
}
TIME = datetime(2024, 7, 2, tzinfo=timezone.utc)


def write_tile(
    path: Path, left: int, value: float, repeats: tuple[int, int] = (1, 1)
) -> None:
    """Write one test grid containing valid zeros and masked cells.

    Args:
        path: Temporary GeoTIFF file.
        left: West edge of the tile in metres.
        value: Distinguishing cell value for the top left corner.
        repeats: Copies of the two-by-two pattern down and across the grid.
    """
    pixels = np.tile(np.array([[value, 0], [-9999, 1]], dtype="float32"), repeats)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        dtype="float32",
        count=1,
        width=pixels.shape[1],
        height=pixels.shape[0],
        crs="EPSG:3857",
        nodata=-9999,
        transform=from_origin(left, 20, 10, 10),
    ) as target:
        target.write(pixels, 1)


@pytest.mark.parametrize(
    ("repeats", "averaged_levels"),
    [
        pytest.param((1, 1), (), id="single-tile"),
        pytest.param((1, 1), (2,), id="single-tile-averaged"),
        pytest.param((4, 1024), (), id="no-overviews"),
        pytest.param((4, 1024), (2,), id="partial"),
        pytest.param((4, 1024), (2, 4), id="averaged"),
    ],
)
def test_capture_and_publish_observation(
    tmp_path: Path, repeats: tuple[int, int], averaged_levels: tuple[int, ...]
) -> None:
    """Keep published pixels and overviews after rollback, retry and private removal.

    Args:
        tmp_path: Isolated original data and managed pin directory.
        repeats: Copies of the pattern for a single tile or a grid spanning four tiles.
        averaged_levels: Factors of any averaged overviews on the original observation.
    """
    path = tmp_path / "rain.tif"
    write_tile(path, 0, 17.5, repeats)
    if averaged_levels:
        with rasterio.open(path, "r+") as source:
            source.build_overviews(averaged_levels, rasterio.enums.Resampling.average)
    observation = TemporalObservation(
        path,
        TIME,
        None,
        TIME,
        TIME,
        from_origin(0, 20, 10, 10),
        rasterio.crs.CRS.from_epsg(3857),
        -9999,
    )
    lookup = AsyncMock(
        return_value={"id": "rain", "collection": SOURCE["collectionId"], "assets": {}}
    )
    rules = CatalogRuleCache(lookup)
    pins = RasterPinCatalog(tmp_path / "pins", rules.for_layer)
    catalog = Mock(
        get_observations=AsyncMock(return_value=(observation,)),
        get_temporal_metadata=AsyncMock(
            return_value=TemporalVariableMetadata("mm", "accumulation")
        ),
    )
    access = RasterSourceAccess(catalog, pins=pins)
    selection = ObservationPin(
        kind="observation",
        name="Rain on July 2",
        detail="July 2",
        source={**SOURCE, "time": TIME},
    )
    private = asyncio.run(
        capture_pin(selection, OWNER, pins, access, Mock(), LocalReadSlots(1))
    )
    path.unlink()
    assert private.metadata["unit"] == "mm"
    assert private.metadata["source"]["variable"] == "precip"
    assert str(tmp_path) not in private.model_dump_json()
    with pytest.raises(SourceFileError):
        pins.read(private.pinId, "different browser")
    with pytest.raises(ValidationError):
        PinnedRasterReference(kind="pinnedRaster", pinId="../data.tif")
    view = json.loads(
        (Path(__file__).parent / "fixtures/saved-map-catalog.json").read_text()
    )
    raster = view["layers"][0]
    view["layers"] = [
        {
            "pinId": private.pinId,
            "visible": True,
            "opacity": 0.7,
            "style": raster["style"],
        }
    ]
    payload = MapPublicationRequest(title="Rainfall", slug="rainfall", view=view)
    request = Request(
        {
            "type": "http",
            "headers": [(b"cookie", f"{PROCESSING_COOKIE}={COOKIE}".encode())],
        }
    )
    store = Mock()
    authority = SharedMapAccess(store, Mock(), lookup, pins)
    assert authority.pin_inputs(payload.view, OWNER) == {
        (SOURCE["collectionId"], "rain"): ["Rain on July 2"]
    }
    with pytest.raises(SavedMapError):
        authority.pin_inputs(payload.view, None)
    store.create_saved_map.side_effect = SavedMapError(409, "Name in use")
    with pytest.raises(SavedMapError):
        write_reviewed_map(store, authority, request, payload, Mock())
    assert list(pins.root.iterdir()) == [pins.root / private.pinId]
    store.create_saved_map.side_effect = None
    write_reviewed_map(store, authority, request, payload, Mock())
    published = store.create_saved_map.call_args.args[0].view
    identifier = published.layers[0].pinId
    assert identifier != private.pinId
    assert payload.view.layers[0].pinId == private.pinId
    assert authority.pin_inputs(published, None) == {
        (SOURCE["collectionId"], "rain"): ["Rain on July 2"]
    }
    # A saved raster and a hidden source can share one dataset and its rules.
    source_layer = {
        **raster,
        "catalogItem": {"collection": SOURCE["collectionId"], "id": "rain"},
        "customName": "Daily rainfall",
        "visible": False,
    }
    combined = MapPublicationRequest(
        title="Rainfall",
        slug="rainfall",
        view={
            **view,
            "layers": [source_layer, {**view["layers"][0], "pinId": identifier}],
        },
    )
    properties = {
        "title": "Precipitation",
        RULES_KEY: [
            {"admin_group": "rain-admin", "shared_maps": "disabled"},
            {"groups": ["weather"], "view": "public", "shared_maps": "key_required"},
        ],
    }
    keys = Mock()
    keys.active_groups.return_value = frozenset({"rain-admin"})
    restricted = SharedMapAccess(
        store, keys, AsyncMock(return_value={"properties": properties}), pins
    )
    review, grants = asyncio.run(restricted.review(combined.view, request))
    (dataset,) = review.datasets
    assert dataset.layer_names == ["Daily rainfall", "Rain on July 2"]
    assert dataset.needs_access_key
    assert dataset.blocker == "Use an access key that allows publishing."
    assert not grants
    app = FastAPI()
    app.include_router(
        create_raster_pin_router(pins, access, Mock(), LocalReadSlots(1), 365 * 86400)
    )
    headers = {"X-EOLab-Processing": "1"}
    url = "/api/raster-pins/" + private.pinId
    with TestClient(app, base_url="https://testserver") as client:
        assert client.delete(url, headers=headers).status_code == 404
        client.cookies.clear()
        client.cookies.set(PROCESSING_COOKIE, COOKIE, domain="testserver.local")
        assert client.delete(url).status_code == 403
        cross_origin = {**headers, "Origin": "https://elsewhere.example"}
        assert client.delete(url, headers=cross_origin).status_code == 403
        published_url = "/api/raster-pins/" + identifier
        assert client.delete(published_url, headers=headers).status_code == 404
        assert pins.available(private.pinId)
        token = pins.retain_source(private.pinId, OWNER)
        assert pins.get_retained_source(token).samefile(
            pins.root / private.pinId / "data.tif"
        )
        assert client.delete(url, headers=headers).status_code == 204
        assert not pins.available(private.pinId)
        assert client.delete(url, headers=headers).status_code == 404
    restarted = RasterPinCatalog(pins.root)
    restarted.remove_unretained_sources({token})
    with rasterio.open(restarted.get_retained_source(token)) as retained:
        assert retained.read(1)[0, 0] == 17.5
    with pytest.raises(SourceFileError):
        restarted.get_retained_source("../" + identifier)
    restarted.remove_unretained_sources(set())
    with pytest.raises(SourceFileError):
        restarted.get_retained_source(token)
    ref = pinned_raster_source("eolab:pin_" + identifier)
    data = asyncio.run(access.resolve(ref))
    with rasterio.open(data.data) as result:
        assert result.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert result.transform == observation.transform
        np.testing.assert_array_equal(
            result.read(1), np.tile([[17.5, 0], [-9999, 1]], repeats)
        )
        np.testing.assert_array_equal(
            result.read_masks(1), np.tile([[255, 255], [0, 255]], repeats)
        )
        levels = result.overviews(1)
        assert levels == ([] if result.width == 2 else [2, 4])
        for level in range(len(levels)):
            with rasterio.open(data.data, overview_level=level) as overview:
                np.testing.assert_array_equal(overview.read(1), 17.5)
    with rules.writing():
        lookup.return_value = None
    with pytest.raises(SourceFileError):
        asyncio.run(access.resolve(ref))


@pytest.mark.parametrize("heat", [False, True])
def test_capture_numeric_results(
    tmp_path: Path, heat: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep a mean or adjacent count tiles for one year past capture.

    Args:
        tmp_path: Private file storage.
        heat: Distinguish retained mean values from multiple aligned count grids.
        monkeypatch: Advance the clock to the private raster's expiry.
    """
    paths = [tmp_path / "a.tif", tmp_path / "b.tif"]
    write_tile(paths[0], 0, 1 if heat else 2.75)
    write_tile(paths[1], 20, 2)
    references = [
        {"kind": "runArtifact", "jobId": k * 32, "artifactId": "c" * 32} for k in "ab"
    ]
    selection = (
        HeatPin(
            kind="heat",
            name="Matches",
            detail="All counts",
            sources=references,
            minimum=0,
            rules=[{"label": k, "cutoff": 1.5, "atMost": False} for k in "ab"],
        )
        if heat
        else SummaryPin(
            kind="summary", name="Mean", detail="July", source=references[0]
        )
    )
    readers = Mock()
    readers.catalog.get_temporal_metadata = AsyncMock(
        return_value=TemporalVariableMetadata("mm", "accumulation")
    )
    for method, path in zip(("open_for_metadata", "open"), paths):
        lease = MagicMock()
        lease.__aenter__.return_value = RasterReadSource(
            path, (path.name,), "abc", True
        )
        getattr(readers, method).return_value = lease
    processing = Mock(
        pin_provenance=AsyncMock(
            side_effect=[
                (
                    {
                        "source": {**SOURCE, "startTime": TIME.isoformat()},
                        "reduction": {"reducer": "mean"},
                    },
                    (CatalogUse(collection="weather", item=item, action="analyze"),),
                )
                for item in ("rain", "snow")
            ]
        )
    )
    pins = RasterPinCatalog(tmp_path / "pins")
    started = time.time()
    captured = asyncio.run(
        capture_pin(selection, OWNER, pins, readers, processing, LocalReadSlots(1))
    )
    for path in paths:
        path.unlink()
    record = pins.read(captured.pinId, OWNER)
    assert record.expires is not None
    assert started + 365 * 86_400 <= record.expires <= time.time() + 365 * 86_400
    assert record.datasets == (
        (("weather", "rain"), ("weather", "snow")) if heat else (("weather", "rain"),)
    )
    with rasterio.open(pins.root / captured.pinId / "data.tif") as grid:
        assert grid.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        if heat:
            assert record.metadata["minimum"] == 0
            assert record.metadata["rules"][1]["cutoff"] == 1.5
            assert grid.read(1).tolist() == [[1, 0, 2, 0], [-9999, 1, -9999, 1]]
        else:
            assert record.metadata["reduction"] == {"reducer": "mean"}
            assert grid.read(1)[0, 0] == 2.75
    monkeypatch.setattr(time, "time", lambda: record.expires - 1)
    assert pins.read(captured.pinId, OWNER).expires == record.expires
    monkeypatch.setattr(time, "time", lambda: record.expires)
    with pytest.raises(SourceFileError):
        pins.read(captured.pinId, OWNER)

    monkeypatch.setattr(time, "time", lambda: record.expires - 1)
    link = Path.hardlink_to

    def expire_before_link(target: Path, original: Path) -> None:
        """Expire the original after authorization and before the atomic link.

        Args:
            target: Destination for the retained original.
            original: Saved raster whose lifetime ends during admission.

        Raises:
            FileNotFoundError: The expiry sweep removed the original.
        """
        monkeypatch.setattr(time, "time", lambda: record.expires)
        pins.sweep()
        link(target, original)

    monkeypatch.setattr(Path, "hardlink_to", expire_before_link)
    with pytest.raises(SourceFileError) as expired:
        pins.retain_source(captured.pinId, OWNER)
    assert expired.value.status == 404
    assert not list(pins.root.rglob("*.tif"))
    assert not pins.available(captured.pinId)

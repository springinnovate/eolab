"""Exercise native vector field reads and Processing clips sharing worker slots."""

import asyncio
import struct
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from threading import Event
from typing import Any, BinaryIO
from uuid import UUID

from fastapi import FastAPI
import httpx2
import psycopg
import pytest

from app_support import post_until_disconnect, send_until_disconnect
from eolab_app.catalog_selection import FeatureMatches, VectorFilter
from eolab_app.feature_intersection import IntersectionLayer, match_features
from eolab_app.main import create_app
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.models import ProcessingLimits
from eolab_app.routes.vectors import create_vector_feature
from eolab_app.routes.vector_sampling import create_vector_sampling_router
from eolab_app.vector.publication import VectorPublicationService
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector.sources import MountedVectorResolver, PublishedVectorRegistry
from eolab_app.vector.styles import default_vector_style
from eolab_app.vector_fields import visit_vector_fields
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted
from tests.test_vector_categories import assessed_category_item, category_service
from tests.test_vector_filters import context, predicate
from tests.test_vector_publication import StaticCatalog, assessed_shapefile_item
from tests.test_uploaded_vector_rendering import RecordingRenderer
from tests.test_vector_uploads import HEADERS as UPLOAD_HEADERS, write_layer

_ROOT = "/api/vector-rendering"
_COUNT = _ROOT + "/filter-counts"
_TICKETS = (
    "SELECT j.status,s.urgency,s.scheduling_group,j.operation,j.expires_at IS NULL "
    "FROM processing.jobs j JOIN processing.job_subscribers s ON s.job_id=j.id "
    "WHERE j.operation LIKE 'vector.%'"
)


@pytest.fixture
def vector_app(
    request: pytest.FixtureRequest,
    store: PostgresJobStore,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[FastAPI, dict[str, str]]:
    """Compose vector HTTP routes with the clip's database and an assessed original.

    Args:
        request: Optional assessed dataset fixture; defaults to the eight-row GeoPackage.
        store: Disposable PostgreSQL executor database.
        configured_environment: Isolated application settings.
        version_file_path: Application build identity.
        tmp_path: Directory holding the assessed vector dataset.
        monkeypatch: Configure the source mount, database and external publisher.

    Returns:
        Application and the catalog identifiers accepted by its public routes.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("EOLAB_WORKER_COUNT", str(store.limits.worker_count))
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    monkeypatch.setattr(
        "eolab_app.main.GeoServerVectorPublisher",
        lambda client, url, *, scan_root, local_root: RecordingRenderer(),
    )
    monkeypatch.setattr(
        "eolab_app.main.VectorPublicationService",
        partial(VectorPublicationService, filter_count_queue_capacity=1),
    )
    item, _ = getattr(request, "param", assessed_category_item)(tmp_path)
    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda request: httpx2.Response(200, json=item)
        ),
    )
    return app, {"itemId": item["id"], "collectionId": item["collection"]}


@pytest.mark.parametrize("vector_app", [assessed_shapefile_item], indirect=True)
def test_map_index_waits_for_clip_and_keeps_slot_until_file_closes(
    vector_app: tuple[FastAPI, dict[str, str]], boundary: Any, store: PostgresJobStore,
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Apply a Shapefile map filter, withdraw a queued read and disconnect an active read.

    Args:
        vector_app: Production map routes and an admitted one-point Shapefile.
        boundary: Processing clip client and native worker sharing the same database.
        store: One-worker PostgreSQL scheduler.
        tmp_path: Mounted source, index and clip checkpoints.
        monkeypatch: Run the spatial comparison locally and observe actual index file closure.
    """
    app, source = vector_app
    clip_api, worker, _, _, _ = boundary
    index_path = tmp_path / "roads.fix"
    index_path.write_bytes(struct.pack(">Bqiqi", 1, 1, 0, 41, 0))
    comparison_count = 0
    comparisons_done, return_matches = asyncio.Event(), asyncio.Event()
    clip_started, resume = tmp_path / "clip-started", tmp_path / "resume"
    opened, release, closed = Event(), Event(), Event()
    path_open = Path.open

    async def compare(
        self: VectorSamplingService, target: IntersectionLayer,
        boundaries: dict[str, IntersectionLayer], predicate: VectorFilter,
    ) -> FeatureMatches:
        """Read both requests' real features before the clip takes the only slot.

        Args:
            target: Authorized, unfiltered original passed by the production route.
            boundaries: Selected drawing views keyed by their layer IDs.
            predicate: Combined attribute and spatial conditions.

        Returns:
            Matching native record IDs and the whole-layer count.
        """
        nonlocal comparison_count
        matches = await asyncio.to_thread(match_features, target, boundaries, predicate)
        comparison_count += 1
        if comparison_count >= 2:
            comparisons_done.set()
        await return_matches.wait()
        return matches

    @contextmanager
    def held_index(file: BinaryIO) -> Iterator[BinaryIO]:
        """Delay the file read and signal after the real handle is closed.

        Args:
            file: Open binary GeoTools index.

        Yields:
            The original file for the production parser.
        """
        try:
            with file:
                opened.set()
                assert release.wait(15)
                yield file
        finally:
            assert file.closed
            closed.set()

    def observe_open(path: Path, *args: Any, **kwargs: Any) -> Any:
        """Observe the map index while leaving every other filesystem access alone.

        Args:
            path: File passed to Path.open.
            *args: Original positional arguments.
            **kwargs: Original keyword arguments.

        Returns:
            The original file or the observed index context.
        """
        file = path_open(path, *args, **kwargs)
        return held_index(file) if path == index_path else file

    monkeypatch.setattr(VectorSamplingService, "compare_layers", compare)
    monkeypatch.setattr(Path, "open", observe_open)
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, clip_started, resume),
    )
    endpoint = "/api/vector-filters/map"
    headers = {**UPLOAD_HEADERS, "X-EOLab-Processing": "1"}
    selection = {
        **source, "assetKey": "shp", "layerName": "roads",
        "filter": {"match": "any", "rules": [
            {"operator": "intersects", "layerId": str(UUID(int=1)),
             "source": {"kind": "drawing", "polygonArea": None}},
            {"field": "name", "operator": "eq", "value": "site"},
        ]},
    }

    async def exercise() -> None:
        """Observe shared admission and cancellation through real request and file boundaries."""
        async with (
            asyncio.timeout(60), app.router.lifespan_context(app),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app), base_url="https://testserver") as http,
            asyncio.TaskGroup() as tasks,
        ):
            layer = await http.post(_ROOT + "/layers", json=source)
            layer.raise_for_status()
            body = {"layerName": layer.json()["layerName"], "selection": selection}
            request = http.build_request("POST", endpoint, json=body, headers=headers)
            abandon, disconnect = asyncio.Event(), asyncio.Event()
            running = None
            try:
                pending = tasks.create_task(http.post(endpoint, json=body, headers=headers))
                queued = tasks.create_task(send_until_disconnect(app, request, abandon))
                while not comparisons_done.is_set():
                    assert not pending.done(), pending.result().text
                    await asyncio.sleep(0.01)
                clip = submitted(clip_api, clip_inputs(clip_api))
                running = tasks.create_task(worker.run_once())
                while not clip_started.exists():
                    await asyncio.sleep(0.02)
                return_matches.set()
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    while len(rows := db.execute(_TICKETS).fetchall()) < 2:
                        assert not opened.is_set(), "Map index opened while the clip held the only slot"
                        await asyncio.sleep(0.01)
                    assert all(r[:2] == ("queued", 0) and r[2].startswith("browser:")
                               and r[3] == "vector.map-feature-ids.v1" for r in rows)
                    abandon.set()
                    assert await queued == 499 and not opened.is_set()
                    assert len(db.execute(_TICKETS).fetchall()) == 1
                    release.set()
                    resume.touch()
                    result = await pending
                    result.raise_for_status()
                    assert result.json()["count"] == {"matched": 1, "total": 1, "complete": True}
                    assert opened.is_set() and closed.is_set()
                    assert not db.execute(_TICKETS).fetchall()
                    assert clip_api.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"]["validPixels"] == 6400

                    opened.clear()
                    release.clear()
                    closed.clear()
                    active = tasks.create_task(send_until_disconnect(app, request, disconnect))
                    assert await asyncio.to_thread(opened.wait, 4)
                    disconnect.set()
                    done, _ = await asyncio.wait({active}, timeout=0.15)
                    assert not done and not closed.is_set()
                    assert db.execute(_TICKETS).fetchone()[:2] == ("running", 0)
                    release.set()
                    assert await active == 499 and closed.is_set()
                    assert not db.execute(_TICKETS).fetchall()
            finally:
                return_matches.set()
                release.set()
                resume.touch()
                abandon.set()
                disconnect.set()
                if running is not None:
                    await running

    asyncio.run(exercise())


def test_selected_attributes_wait_for_a_clip_and_withdraw_on_disconnect(
    vector_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Read ordered GeoPackage attributes after a clip frees the only worker.

    Args:
        vector_app: Production HTTP routes and the admitted eight-row GeoPackage.
        boundary: Processing client and native clip worker.
        store: Shared one-worker PostgreSQL database.
        tmp_path: Native clip checkpoints.
        monkeypatch: Hold the clip after its native process starts.
    """
    app, source = vector_app
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    endpoint = "/api/vector-sampling/features"
    selection = {**source, "assetKey": "data", "layerName": "categories", "filter": {}}
    body = {"selection": selection, "featureIds": ["6", "2"]}

    async def exercise() -> None:
        """Observe both browser requests in the queue and check the two final results."""
        async with (
            asyncio.timeout(60),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
            asyncio.TaskGroup() as reads,
        ):
            clip = submitted(client, clip_inputs(client))
            running = reads.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                empty = await http.post(endpoint, json={**body, "featureIds": []})
                empty.raise_for_status()
                assert empty.json()["features"] == []
                pending = reads.create_task(http.post(endpoint, json=body))
                abandoned = reads.create_task(
                    post_until_disconnect(app, endpoint, body, disconnect)
                )
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    while len(rows := db.execute(_TICKETS).fetchall()) < 2:
                        assert (
                            not pending.done() and not abandoned.done()
                        ), "Selected attributes finished while the clip held the only worker"
                        await asyncio.sleep(0.02)
                    assert all(
                        row[:2] == ("queued", 0)
                        and row[2].startswith("browser:")
                        and row[3:] == ("vector.feature-attributes.v1", True)
                        for row in rows
                    )
                    disconnect.set()
                    assert await abandoned == 499
                    assert len(db.execute(_TICKETS).fetchall()) == 1
                    resume.touch()
                    result = await pending
                    result.raise_for_status()
                    assert db.execute(_TICKETS).fetchall() == []
                assert [
                    (
                        row["id"],
                        row["properties"]["category"],
                        row["properties"]["score"],
                    )
                    for row in result.json()["features"]
                ] == [("6", "C", 2.0), ("2", "A", 1.0)]
            finally:
                disconnect.set()
                resume.touch()
                await running
            assert (
                client.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"][
                    "validPixels"
                ]
                == 6400
            )

    asyncio.run(exercise())


def test_private_result_metadata_waits_for_clip_without_leasing(
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
) -> None:
    """Queue both private metadata readers, then check the original polygon and attributes.

    Args:
        boundary: Processing HTTP client and real native clip worker.
        store: One-slot PostgreSQL database shared by the app and worker.
        tmp_path: Real GeoPackage and clip checkpoints.
        monkeypatch: Hold the running clip and supply the owned result-file boundary.
        request: Compose the vector application after installing the file authority.
    """
    from hashlib import sha256

    from eolab_app.routes.processing import COOKIE
    from tests.test_artifact_vector_rendering import (
        BASE,
        HEADERS,
        PRIVATE,
        VectorFileAuthority,
    )

    path = tmp_path / "private.gpkg"
    write_layer(path, layer="features")
    authority = VectorFileAuthority(path)
    token = "c" * 64
    authority.owners = {sha256(token.encode()).hexdigest()}
    monkeypatch.setattr(
        "eolab_app.main.create_model_source_files", lambda _: authority.files()
    )
    app, _ = request.getfixturevalue("vector_app")
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    body = {
        "selection": {**PRIVATE, "layerName": "features", "filter": {}},
        "featureIds": ["1"],
    }
    endpoint = "/api/vector-sampling/features"

    async def exercise() -> None:
        """Observe both queued metadata reads and the delivered original file values."""
        async with (
            asyncio.timeout(60),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
            asyncio.TaskGroup() as requests,
        ):
            clip = submitted(client, clip_inputs(client))
            running = requests.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                assert (await http.get(BASE)).status_code == 404
                http.cookies.set(COOKIE, token, domain="testserver.local", path="/")
                abandoned = requests.create_task(
                    send_until_disconnect(
                        app, http.build_request("GET", BASE), disconnect
                    )
                )
                sample = requests.create_task(
                    http.post(endpoint, headers=HEADERS, json=body)
                )
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    while len(rows := db.execute(_TICKETS).fetchall()) < 2:
                        assert (
                            not abandoned.done() and not sample.done()
                        ), "Private metadata read bypassed the running clip"
                        await asyncio.sleep(0.02)
                    assert {row[3] for row in rows} == {
                        "vector.result-layer-metadata.v1",
                        "vector.result-selection-schema.v1",
                    }
                    assert all(
                        row[:2] == ("queued", 0) and row[2].startswith("browser:")
                        for row in rows
                    )
                    assert not authority.leases and authority.sequence == 0
                    disconnect.set()
                    assert await abandoned == 499
                    assert not authority.leases
                    (remaining,) = db.execute(_TICKETS).fetchall()
                    assert remaining[3] == "vector.result-selection-schema.v1"
                    describe = requests.create_task(http.get(BASE))
                    resume.touch()
                    description, selected = await asyncio.gather(describe, sample)
                    description.raise_for_status()
                    selected.raise_for_status()
                    metadata = description.json()
                    assert (
                        metadata["layerName"] == "features"
                        and metadata["featureCount"] == 1
                    )
                    assert metadata["fields"] == {
                        "label": "str",
                        "count": "int",
                        "weight": "float",
                    }
                    assert metadata["geometryKind"] == "polygon"
                    assert metadata["bbox"] == pytest.approx(
                        [0, 0, 0.00898315, 0.00898315]
                    )
                    (feature,) = selected.json()["features"]
                    assert (feature["id"], feature["properties"]) == (
                        "1",
                        {"label": "Café wetlands", "count": 7, "weight": 2.5},
                    )
                    assert not authority.leases and not db.execute(_TICKETS).fetchall()
            finally:
                disconnect.set()
                resume.touch()
                await running
            assert (
                client.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"][
                    "validPixels"
                ]
                == 6400
            )

    asyncio.run(exercise())


def test_clip_blocks_only_uncached_counts(
    vector_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Serve cached and admitted totals during a clip and withdraw a disconnected miss.

    Args:
        vector_app: Composed vector HTTP application and admitted layer identity.
        boundary: Real Processing HTTP client and worker.
        store: Shared one-slot database.
        tmp_path: Native clip checkpoints.
        monkeypatch: Hold the clip after its native start.
    """
    app, source = vector_app
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    cached = {
        **source,
        "filter": predicate(("category", "eq", "A")).model_dump(mode="json"),
    }
    miss = {
        **source,
        "filter": predicate(("category", "eq", "A"), ("score", "ge", 1)).model_dump(
            mode="json"
        ),
    }

    async def exercise() -> None:
        """Read both SQL and OGR counts and observe ticket ownership through cancellation."""
        async with (
            asyncio.timeout(60),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
        ):
            (await http.post(_ROOT + "/layers", json=source)).raise_for_status()
            warm = await http.post(_COUNT, json=cached)
            assert warm.json() == {"matched": 3, "total": 8, "complete": True}
            clip = submitted(client, clip_inputs(client))
            running = asyncio.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.01)
                with psycopg.connect(store.conninfo, autocommit=True) as db:

                    async def wait_for_count(request: asyncio.Task[Any]) -> None:
                        """Observe an interactive ticket before permitting native execution.

                        Args:
                            request: Count which must remain queued behind the clip.
                        """
                        while (row := db.execute(_TICKETS).fetchone()) is None:
                            if request.done():
                                pytest.fail(
                                    f"Count finished while the clip held the only slot: {request.result()}"
                                )
                            await asyncio.sleep(0.01)
                        assert row[:2] == ("queued", 0) and row[2].startswith(
                            "browser:"
                        )

                    abandoned = asyncio.create_task(
                        post_until_disconnect(app, _COUNT, miss, disconnect)
                    )
                    await wait_for_count(abandoned)
                    disconnect.set()
                    assert await abandoned == 499
                    assert db.execute(_TICKETS).fetchall() == []
                    pending = asyncio.create_task(http.post(_COUNT, json=miss))
                    await wait_for_count(pending)
                    full = await http.post(_COUNT, json=miss)
                    assert (
                        full.status_code == 429 and full.headers["Retry-After"] == "2"
                    )
                    assert (
                        full.json()["detail"]["category"] == "filter_count_queue_full"
                    )
                    assert len(db.execute(_TICKETS).fetchall()) == 1
                    assert (await http.post(_COUNT, json=cached)).json() == warm.json()
                    assert (
                        await http.post(_COUNT, json={**source, "filter": {}})
                    ).json() == {"matched": 8, "total": 8, "complete": True}
                    (await http.post(_ROOT + "/filters", json=miss)).raise_for_status()
                    assert db.execute(
                        "SELECT count(*) FROM processing.jobs WHERE status='running'"
                    ).fetchone() == (1,)
                    assert not pending.done()
                    resume.touch()
                    result = await pending
                    result.raise_for_status()
                    assert result.json() == {"matched": 2, "total": 8, "complete": True}
                    assert db.execute(_TICKETS).fetchall() == []
            finally:
                resume.touch()
                disconnect.set()
                await running
            assert (
                client.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"][
                    "validPixels"
                ]
                == 6400
            )

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "store",
    [ProcessingLimits(worker_count=n) for n in (1, 2)],
    indirect=True,
    ids=["one-slot", "two-slots"],
)
def test_uploaded_layer_metadata_shares_capacity_with_a_running_clip(
    vector_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Check private upload counts and bounds with a real clip occupying a slot.

    Args:
        vector_app: Production upload and rendering routes with an external publisher fake.
        boundary: Processing client and native clip worker.
        store: Shared queue configured with one or two workers.
        tmp_path: Projected GeoPackage and native clip checkpoints.
        monkeypatch: Hold the clip after it starts.
    """
    app, _ = vector_app
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )

    async def exercise() -> None:
        """Check the HTTP results and the tickets belonging to the upload owner."""
        async with (
            asyncio.timeout(60),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
            asyncio.TaskGroup() as requests,
        ):
            upload = await http.post(
                "/api/vector-uploads",
                params={"name": "Wetlands"},
                headers=UPLOAD_HEADERS,
                content=write_layer(tmp_path / "wetlands.gpkg"),
            )
            upload.raise_for_status()
            base = f"{_ROOT}/uploads/{upload.json()['id']}"
            publish = base + "/layers"
            clip = submitted(client, clip_inputs(client))
            status_url = f"/api/processing/jobs/{clip['jobId']}"
            running = asyncio.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                pending = requests.create_task(
                    http.post(publish, headers=UPLOAD_HEADERS)
                )
                if store.limits.worker_count == 1:
                    abandoned = requests.create_task(
                        send_until_disconnect(
                            app,
                            http.build_request("POST", publish, headers=UPLOAD_HEADERS),
                            disconnect,
                        )
                    )
                    with psycopg.connect(store.conninfo, autocommit=True) as db:
                        while len(rows := db.execute(_TICKETS).fetchall()) < 2:
                            assert (
                                not pending.done()
                            ), "Upload metadata bypassed the occupied slot"
                            assert (
                                not abandoned.done()
                            ), "Disconnected test request did not queue"
                            await asyncio.sleep(0.02)
                        assert all(
                            row[:2] == ("queued", 0)
                            and row[2].startswith("browser:")
                            and row[3] == "vector.upload-metadata.v1"
                            for row in rows
                        )
                        assert rows[0][2] == rows[1][2]
                        assert (
                            await send_until_disconnect(
                                app,
                                httpx2.Request(
                                    "POST",
                                    f"https://testserver{publish}",
                                    headers=UPLOAD_HEADERS,
                                ),
                                disconnect,
                            )
                            == 404
                        )
                        disconnect.set()
                        assert await abandoned == 499
                        assert len(db.execute(_TICKETS).fetchall()) == 1
                    resume.touch()
                layer = await pending
                layer.raise_for_status()
                assert layer.json()["bbox"] == pytest.approx(
                    [0, 0, 0.00898315284, 0.00898315280]
                )
                assert layer.headers["Cache-Control"] == "private, no-store"
                total = await http.post(
                    base + "/filter-counts", headers=UPLOAD_HEADERS, json={"filter": {}}
                )
                assert total.json() == {"matched": 1, "total": 1, "complete": True}
                if store.limits.worker_count == 2:
                    assert client.get(status_url).json()["status"] == "running"
            finally:
                disconnect.set()
                resume.touch()
                await running
            assert client.get(status_url).json()["result"]["validPixels"] == 6400

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "store",
    [ProcessingLimits(worker_count=n) for n in (1, 2)],
    indirect=True,
    ids=["one-slot", "two-slots"],
)
def test_field_summaries_share_capacity_with_a_running_clip(
    vector_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Check the actual field results on each side of the interactive reservation.

    Args:
        vector_app: Production vector HTTP routes backed by an eight-row GeoPackage.
        boundary: Real Processing clip client and worker.
        store: Shared queue configured with one or two workers.
        tmp_path: Directory for the native clip checkpoint.
        monkeypatch: Hold the clip until both field reads have queued or finished.
    """
    app, source = vector_app
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    numeric = {**source, "field": "score", "method": "equal-interval", "classCount": 3}

    async def exercise() -> None:
        """Observe admission, disconnect and exact results while controlling native exit."""
        async with (
            asyncio.timeout(60),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
            asyncio.TaskGroup() as field_requests,
        ):
            clip = submitted(client, clip_inputs(client))
            status_url = f"/api/processing/jobs/{clip['jobId']}"
            running = asyncio.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                categories = field_requests.create_task(
                    http.post(
                        _ROOT + "/category-summaries",
                        json={**source, "field": "category"},
                    )
                )
                numbers = field_requests.create_task(
                    http.post(_ROOT + "/numeric-classifications", json=numeric)
                )
                if store.limits.worker_count == 1:
                    (await http.post(_ROOT + "/layers", json=source)).raise_for_status()
                    plain = default_vector_style("polygon").model_dump(
                        by_alias=True, mode="json"
                    )
                    graduated = {
                        **plain,
                        "graduated": {
                            "field": "score",
                            "method": "equal-interval",
                            "classCount": 3,
                            "palette": "blues",
                            "rules": [],
                        },
                    }
                    abandoned = field_requests.create_task(
                        post_until_disconnect(
                            app,
                            _ROOT + "/styles",
                            {**source, "style": graduated},
                            disconnect,
                        )
                    )
                    with psycopg.connect(store.conninfo, autocommit=True) as db:
                        while len(rows := db.execute(_TICKETS).fetchall()) < 3:
                            for request in (categories, numbers, abandoned):
                                if request.done():
                                    pytest.fail(
                                        f"A field request finished while the clip held the only slot: {request.result()}"
                                    )
                            await asyncio.sleep(0.02)
                        assert sorted(row[3] for row in rows) == [
                            "vector.category-summary.v1",
                            "vector.numeric-classification.v1",
                            "vector.numeric-classification.v1",
                        ]
                        assert all(
                            row[:2] == ("queued", 0)
                            and row[2].startswith("browser:")
                            and row[4]
                            for row in rows
                        )
                        async with asyncio.timeout(5):
                            styled = await http.post(
                                _ROOT + "/styles", json={**source, "style": plain}
                            )
                        styled.raise_for_status()
                        assert styled.json()["style"] == plain
                        disconnect.set()
                        assert await abandoned == 499
                        assert len(db.execute(_TICKETS).fetchall()) == 2
                    resume.touch()
                category_response, numeric_response = await asyncio.gather(
                    categories, numbers
                )
                category_response.raise_for_status()
                numeric_response.raise_for_status()
                if store.limits.worker_count == 2:
                    assert client.get(status_url).json()["status"] == "running"
                summary = category_response.json()
                assert [
                    (entry["value"]["value"], entry["count"])
                    for entry in summary["values"]
                ] == [
                    ("A", 3),
                    ("B", 2),
                    ("C", 1),
                ]
                assert (
                    summary["scannedFeatureCount"],
                    summary["nullCount"],
                    summary["unsupportedValueCount"],
                ) == (8, 1, 1)
                classes = numeric_response.json()["classes"]
                assert [c["count"] for c in classes] == [3, 3, 2]
                assert classes[0]["minimum"] is None and classes[-1]["maximum"] is None
                assert [c["maximum"] for c in classes[:-1]] == pytest.approx(
                    [2 / 3, 4 / 3]
                )
            finally:
                disconnect.set()
                resume.touch()
                await running
            assert client.get(status_url).json()["result"]["validPixels"] == 6400

    asyncio.run(exercise())


@pytest.mark.parametrize(
    ("queue_capacity", "status", "category"),
    [(0, 429, "filter_count_queue_full"), (1, 503, "filter_count_queue_timeout")],
)
def test_wait_limits_and_cached_counts_during_scheduler_outage(
    store: PostgresJobStore,
    tmp_path: Path,
    queue_capacity: int,
    status: int,
    category: str,
) -> None:
    """Distinguish a full queue from an expired wait and serve cached counts during an outage.

    Args:
        store: One-slot scheduler whose actual connection pool will be closed.
        tmp_path: Original eight-row GeoPackage used for successful counts.
        queue_capacity: Zero admits only immediate starts. One allows a single waiter.
        status: HTTP failure expected when the only slot is held.
        category: Browser-visible reason for the rejected count.
    """
    slots = store.request_slots()
    service, registry, item, _, _ = context(
        tmp_path, count_slots=slots, queue_capacity=queue_capacity, queue_wait_seconds=1
    )
    app = FastAPI()
    app.include_router(create_vector_feature(None, service, None, registry).router)
    source = {"collectionId": item["collection"], "itemId": item["id"]}
    warm = {
        **source,
        "filter": predicate(("category", "eq", "B")).model_dump(mode="json"),
    }
    cold = {**source, "filter": predicate(("score", "ge", 1)).model_dump(mode="json")}

    async def exercise() -> None:
        """Reject only native misses when no slot or no database is available."""
        try:
            async with httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http:
                async with slots.acquire("test.occupied.v1", 5):
                    denied = await http.post(_COUNT, json=warm)
                    assert denied.status_code == status
                    assert denied.json()["detail"]["category"] == category
                    assert denied.headers["Retry-After"] == "2"
                    with psycopg.connect(store.conninfo) as db:
                        assert db.execute(_TICKETS).fetchall() == []
                counted = await http.post(_COUNT, json=warm)
                assert counted.json() == {"matched": 2, "total": 8, "complete": True}
                store.close()
                assert (await http.post(_COUNT, json=warm)).json() == counted.json()
                failed = await http.post(_COUNT, json=cold)
                assert (
                    failed.status_code == 502
                    and "scheduler is unavailable" in failed.text
                )
        finally:
            await slots.close()

    asyncio.run(exercise())


def test_field_validation_and_reads_during_scheduler_outage(
    store: PostgresJobStore, tmp_path: Path
) -> None:
    """Preserve local queries and report the scheduler outage for native field reads.

    Args:
        store: Real request scheduler whose database pool will be closed.
        tmp_path: Mount containing the authoritative GeoPackage.
    """
    item, _ = assessed_category_item(tmp_path)
    slots = store.request_slots()
    styles = category_service(item, tmp_path, field_slots=slots)
    app = FastAPI()
    app.include_router(
        create_vector_feature(None, None, styles, PublishedVectorRegistry()).router
    )
    app.include_router(
        create_vector_sampling_router(
            VectorSamplingService(
                StaticCatalog(item),
                MountedVectorResolver(tmp_path),
                attribute_slots=slots,
            )
        )
    )
    source = {"collectionId": item["collection"], "itemId": item["id"]}
    store.close()

    async def exercise() -> None:
        """Submit valid and invalid fields through the same unavailable scheduler."""
        try:
            async with httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http:
                selection = {
                    **source,
                    "assetKey": "data",
                    "layerName": "categories",
                    "filter": {},
                }
                endpoint = "/api/vector-sampling/features"
                empty = await http.post(
                    endpoint, json={"selection": selection, "featureIds": []}
                )
                assert empty.status_code == 200 and empty.json()["features"] == []
                unavailable = await http.post(
                    endpoint, json={"selection": selection, "featureIds": ["1"]}
                )
                assert unavailable.status_code == 502
                assert "scheduler is unavailable" in unavailable.json()["detail"]
                for endpoint, payload in (
                    ("category-summaries", {"field": "category"}),
                    (
                        "numeric-classifications",
                        {"field": "score", "method": "quantile", "classCount": 3},
                    ),
                ):
                    invalid = await http.post(
                        f"{_ROOT}/{endpoint}",
                        json={**source, **payload, "field": "unknown"},
                    )
                    assert invalid.status_code == 409
                    unavailable = await http.post(
                        f"{_ROOT}/{endpoint}", json={**source, **payload}
                    )
                    assert unavailable.status_code == 502
                    assert "scheduler is unavailable" in unavailable.json()["detail"]
        finally:
            await slots.close()

    asyncio.run(exercise())


@pytest.mark.parametrize(
    ("endpoint", "payload"),
    [
        (
            "filter-counts",
            {"filter": predicate(("score", "ge", 1)).model_dump(mode="json")},
        ),
        ("category-summaries", {"field": "category"}),
        (
            "numeric-classifications",
            {"field": "score", "method": "equal-interval", "classCount": 3},
        ),
    ],
)
def test_disconnected_native_field_read_keeps_slot_until_dataset_exit(
    vector_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    monkeypatch: pytest.MonkeyPatch,
    endpoint: str,
    payload: dict[str, Any],
) -> None:
    """Keep the sole slot through a cancelled GeoPackage row visit before starting a clip.

    Args:
        vector_app: Production vector application and original layer identity.
        boundary: Real clip HTTP client and Processing worker.
        store: Shared execution ledger.
        monkeypatch: Pause the real OGR iterator while its dataset is open.
        endpoint: Field operation that owns the first native read.
        payload: Filter or field options accepted by that operation.
    """
    app, source = vector_app
    client, worker, _, _, _ = boundary
    entered, cancelled, release = Event(), Event(), Event()

    def hold_first_row(
        path: str,
        layer: str,
        fields: tuple[str, ...],
        limit: int,
        stop: Event,
        visit: Callable[[Mapping[str, Any]], None],
        **options: Any,
    ) -> bool:
        """Keep the original dataset open after its consumer receives cancellation.

        Args:
            path: Authorized GeoPackage path.
            layer: Exact source layer.
            fields: Attributes the predicate reads.
            limit: Maximum rows to visit.
            stop: Cancellation event forwarded by the vector service.
            visit: Production count accumulator.
            **options: Native field reader options.

        Returns:
            Whether the original iterator completed.
        """

        def on_row(values: Mapping[str, Any]) -> None:
            """Wait inside the visitor before returning the source row to the counter.

            Args:
                values: Properties of the first matching scan row.
            """
            entered.set()
            assert stop.wait(35)
            cancelled.set()
            assert release.wait(35)
            visit(values)

        return visit_vector_fields(path, layer, fields, limit, stop, on_row, **options)

    monkeypatch.setattr("eolab_app.vector.fields.visit_vector_fields", hold_first_row)
    body = {**source, **payload}

    async def exercise() -> None:
        """Attempt the clip before disconnect, during native cleanup, and after exit."""
        async with (
            asyncio.timeout(60),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
        ):
            (await http.post(_ROOT + "/layers", json=source)).raise_for_status()
            disconnect = asyncio.Event()
            reading = asyncio.create_task(
                post_until_disconnect(app, f"{_ROOT}/{endpoint}", body, disconnect)
            )
            try:
                assert await asyncio.to_thread(entered.wait, 10)
                clip = submitted(client, clip_inputs(client))
                assert (
                    not await worker.run_once()
                ), "Clip started while the GeoPackage reader held the only slot"
                disconnect.set()
                assert await asyncio.to_thread(cancelled.wait, 5)
                assert not reading.done()
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    assert db.execute(_TICKETS).fetchone()[:2] == ("running", 0)
                    assert not await worker.run_once()
                    release.set()
                    assert await reading == 499
                    assert db.execute(_TICKETS).fetchall() == []
                assert await worker.run_once()
                assert (
                    client.get(f"/api/processing/jobs/{clip['jobId']}").json()[
                        "result"
                    ]["validPixels"]
                    == 6400
                )
            finally:
                disconnect.set()
                release.set()
                await reading

    asyncio.run(exercise())

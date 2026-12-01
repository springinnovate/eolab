"""Exercise HTTP filter counts and real Processing clips sharing one worker slot."""

import asyncio
from collections.abc import Callable, Mapping
from functools import partial
from pathlib import Path
from threading import Event
from typing import Any

from fastapi import FastAPI
import httpx2
import psycopg
import pytest

from app_support import post_until_disconnect
from eolab_app.main import create_app
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.routes.vectors import create_vector_feature
from eolab_app.vector.publication import VectorPublicationService
from eolab_app.vector_fields import visit_vector_fields
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted
from tests.test_vector_categories import assessed_category_item
from tests.test_vector_filters import context, predicate
from tests.test_vector_publication import RecordingPublisher

_ROOT = "/api/vector-rendering"
_COUNT = _ROOT + "/filter-counts"
_TICKETS = (
    "SELECT j.status,s.urgency,s.scheduling_group FROM processing.jobs j "
    "JOIN processing.job_subscribers s ON s.job_id=j.id WHERE j.operation='vector.filter-count.v1'"
)


@pytest.fixture
def count_app(
    store: PostgresJobStore,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[FastAPI, dict[str, str]]:
    """Compose the real count route with the clip's database and an eight-row GeoPackage.

    Args:
        store: Disposable PostgreSQL executor database.
        configured_environment: Isolated application settings.
        version_file_path: Application build identity.
        tmp_path: Directory holding the assessed GeoPackage.
        monkeypatch: Configure the source mount, database and external publisher.

    Returns:
        Application and the catalog identifiers accepted by its public routes.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("PROCESSING_WORKER_COUNT", "1")
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    monkeypatch.setattr(
        "eolab_app.main.GeoServerVectorPublisher", lambda *args: RecordingPublisher()
    )
    monkeypatch.setattr(
        "eolab_app.main.VectorPublicationService",
        partial(VectorPublicationService, filter_count_queue_capacity=1),
    )
    item, _ = assessed_category_item(tmp_path)
    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda request: httpx2.Response(200, json=item)
        ),
    )
    return app, {"itemId": item["id"], "collectionId": item["collection"]}


def test_clip_blocks_only_uncached_counts(
    count_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Serve cached and admitted totals during a clip and withdraw a disconnected miss.

    Args:
        count_app: Composed vector HTTP application and admitted layer identity.
        boundary: Real Processing HTTP client and worker.
        store: Shared one-slot database.
        tmp_path: Native clip checkpoints.
        monkeypatch: Hold the clip after its native start.
    """
    app, source = count_app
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


def test_disconnected_native_count_keeps_slot_until_dataset_exit(
    count_app: tuple[FastAPI, dict[str, str]],
    boundary: Any,
    store: PostgresJobStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the sole slot through a cancelled GeoPackage row visit before starting a clip.

    Args:
        count_app: Production vector application and original layer identity.
        boundary: Real clip HTTP client and Processing worker.
        store: Shared execution ledger.
        monkeypatch: Pause the real OGR iterator while its dataset is open.
    """
    app, source = count_app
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
    body = {**source, "filter": predicate(("score", "ge", 1)).model_dump(mode="json")}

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
            count = asyncio.create_task(
                post_until_disconnect(app, _COUNT, body, disconnect)
            )
            try:
                assert await asyncio.to_thread(entered.wait, 10)
                clip = submitted(client, clip_inputs(client))
                assert (
                    not await worker.run_once()
                ), "Clip started while a native vector count held the only slot"
                disconnect.set()
                assert await asyncio.to_thread(cancelled.wait, 5)
                assert not count.done()
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    assert db.execute(_TICKETS).fetchone()[:2] == ("running", 0)
                    assert not await worker.run_once()
                    release.set()
                    assert await count == 499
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
                await count

    asyncio.run(exercise())

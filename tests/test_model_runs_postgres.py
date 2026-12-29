"""Real model HTTP, catalog, PostgreSQL and supervised aggregate boundaries."""

from dataclasses import replace
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from threading import Barrier
from datetime import datetime, timedelta, timezone
import asyncio
import csv
import hashlib
import json
import sqlite3

import httpx2
import numpy
import rasterio
from rasterio.warp import transform as project_coordinates
from pathlib import Path
from typing import Any, Iterator
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import psycopg
from psycopg.types.json import Jsonb
import pytest

from app_support import public_fixture_item
from eolab_app.catalog.geotiff import build_stac_item
from eolab_app.catalog.raster_pins import PinRecord, RasterPinCatalog
from eolab_app.processing.model_definitions import ModelDefinition, ModelRegistry
from eolab_app.processing.stage_progress import stage_snapshot, stage_start
from eolab_app.processing import model_runs
from eolab_app.processing.habitat_models import QueuedHabitat
from eolab_app.processing.model_run_contracts import ModelRunSpec, RunDocument
from eolab_app.processing.model_yaml import parse_yaml
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.service import ProcessingService
from eolab_app.routes.processing import COOKIE, create_processing_router
from test_processing_jobs import (
    boundary,
    store,
    HEADERS,
    AREA,
    clip_inputs,
    _paused_clip,
)
from raster_source_support import SOURCE
from raster_fixture_support import write_source
from tests.test_catalog_temporal import (
    ITEM_KEY,
    TEMPERATURE,
    create_scanner,
    era5_archive,
    scan,
)
from tests.test_temporal_source_access import populate_month
from test_processing_calculations import paused_calculation
from test_polygon_summary_areas import rectangle
from catalog_selection_support import register_selection, write_geopackage_layer
import eolab_app.processing.worker as worker_module
from eolab_app.raster.models import AuthorizedRaster
from eolab_app.processing.job_store import PostgresJobStore


@pytest.mark.parametrize("outcome", ["failed", "cancelled", "interrupted"])
def test_recorded_stages_survive_heartbeats_and_model_history(
    model_boundary: Any, store: PostgresJobStore, outcome: str
) -> None:
    """Read the same timed stages across polls, reopened Runs, and a stopped attempt.

    Args:
        model_boundary: Ordinary model admission and owner-authorized status routes.
        store: Disposable PostgreSQL queue accepting fenced worker measurements.
        outcome: Stop by failure, confirmed cancellation, or worker restart.
    """
    client, _, _ = model_boundary
    request = model_request(
        client,
        "habitat-condition",
        inputs={
            "stack": {
                "predictors": [{"name": "land", "source": SOURCE}],
                "responses": [{"name": "cover", "source": SOURCE}],
                "categoricalPredictor": "land",
            },
            "area": {"kind": "selectedArea", "selectedBounds": AREA},
            "references": {"kind": "raster", "source": SOURCE},
            "habitat_mask": None,
            "preparation": {
                "resampling": {
                    "predictor_0": "nearest",
                    "response_0": "nearest",
                    "reference_mask": "nearest",
                }
            },
        },
    )
    run = submit(client, request)
    url = f"/api/processing/jobs/{run['jobId']}"
    claim = store.claim_next_job()
    identifier, attempt = claim["id"], claim["attempt_id"]
    first = stage_start("preparing_habitat_grid", claim["started_at"])
    fit = stage_start("Fitting response models")
    fit.update(completed=1, total=6, unit="fits")
    assert store.heartbeat(identifier, attempt, stage_snapshot([first]))
    assert (
        client.get(url).json()["progress"]["description"]
        == "Reading the analysis area and building the model grid"
    )
    assert store.heartbeat(identifier, attempt, stage_snapshot([fit]))
    fitting = client.get(url).json()["progress"]
    assert fitting["completed"] == 1
    assert store.heartbeat(identifier, attempt, {}) and store.heartbeat(
        identifier, attempt, stage_snapshot([first])
    )
    assert client.get(url).json()["progress"] == fitting
    publishing = stage_start("publishing_outputs")
    publishing.update(completed=0, total=3, unit="files")
    assert store.heartbeat(identifier, attempt, stage_snapshot([publishing]))
    during = client.get(url).json()
    assert (
        during["status"] == "running"
        and during["artifacts"]["availability"] == "pending"
    )
    assert during["progress"]["description"] == "Checking and saving results"
    assert (
        client.get("/api/processing/model-runs").json()["jobs"][0]["progress"]
        == during["progress"]
    )
    with TestClient(client.app, base_url="https://testserver") as other:
        assert other.get(url).status_code == 404
    if outcome == "interrupted":
        assert store.interrupt_unfinished_jobs_on_restart() == 1
    else:
        if outcome == "cancelled":
            assert client.post(url + "/cancel", headers=HEADERS).status_code == 202
        assert store.finish(
            identifier,
            attempt,
            None,
            {"code": "checking_stopped", "detail": "Publication stopped"},
        )
    stopped = client.get(url).json()
    assert stopped["status"] == outcome
    stages = stopped["progress"]["stages"]
    assert [stage["phase"] for stage in stages] == [
        first["phase"],
        fit["phase"],
        publishing["phase"],
    ]
    assert all(stage["endedAt"] is not None for stage in stages)
    assert stages[-1]["completed"] == 0
    assert (
        stages[-1]["lastProgressAt"]
        == during["progress"]["stages"][-1]["lastProgressAt"]
    )


@pytest.mark.parametrize("state", ["cancelled", "failed", "interrupted"])
def test_undo_restores_terminal_run_history(
    model_boundary: Any, store: PostgresJobStore, state: str
) -> None:
    """Undo restores terminal history and saved inputs without restarting any work.

    Args:
        model_boundary: Real model HTTP and worker composition.
        store: Isolated PostgreSQL lifecycle store.
        state: Terminal outcome to restore, including subscriber cancellation.
    """
    client, worker, _ = model_boundary
    drawing, documents = drawing_input(rectangle(0.1, 9.1, 0.3, 9.3))
    body = model_request(
        client, "raster-clip",
        inputs={"raster": SOURCE, "area": {"kind": "catalogSelection", "selection": drawing}},
    )
    run = submit(client, body, documents)
    base = f"/api/processing/jobs/{run['jobId']}"
    if state == "cancelled":
        assert client.post(base + "/cancel", headers=HEADERS).status_code == 202
    elif state == "interrupted":
        store.interrupt_unfinished_jobs_on_restart()
    else:
        claimed = store.claim_next_job()
        assert store.finish(
            claimed["id"],
            claimed["attempt_id"],
            None,
            {"code": "test_failure", "detail": "Test failure"},
        )
    before = client.get(base).json()
    offer = client.delete(base + "?undo=true", headers=HEADERS).json()["deletionUndo"]
    client.portal.call(worker.cleanup)
    response = client.post(
        base + "/deletion/undo",
        json={"deletionId": offer["deletionId"]},
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == state
    assert response.json()["metadataExpiresAt"] == before["metadataExpiresAt"]
    invocation = client.get(base + "/invocation")
    assert invocation.status_code == 200
    assert invocation.json()["vectorInputNames"] == {drawing["reference"]["id"]: "Study sites"}
    assert not client.portal.call(worker.run_once)
    with store._transaction() as cursor:
        cursor.execute("SELECT FROM processing.inputs WHERE id=%s", (drawing["reference"]["id"],))
        assert cursor.fetchone() is not None
    offer = client.delete(base + "?undo=true", headers=HEADERS).json()["deletionUndo"]
    assert client.post(
        base + "/deletion/dismiss", json={"deletionId": offer["deletionId"]}, headers=HEADERS
    ).status_code == 200
    client.portal.call(worker.cleanup)
    with store._transaction() as cursor:
        cursor.execute("SELECT FROM processing.inputs WHERE id=%s", (drawing["reference"]["id"],))
        assert cursor.fetchone() is None


def test_old_run_history_is_retained_during_undo_without_reviving_metadata(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Keep an old history row for Undo even when ordinary record retention has ended.

    Args:
        model_boundary: Real model HTTP and worker composition.
        store: Isolated lifecycle store used to age a cancelled run.
    """
    client, worker, _ = model_boundary
    run = submit(client, model_request(client))
    identifier = run["jobId"]
    base = f"/api/processing/jobs/{identifier}"
    assert client.post(base + "/cancel", headers=HEADERS).status_code == 202
    client.portal.call(worker.cleanup)
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET updated_at=now()-interval '8 days',"
            "expires_at=now()-interval '1 day',metadata_expires_at=now()-interval '1 day' WHERE id=%s",
            (identifier,),
        )
    offer = client.delete(base + "?undo=true", headers=HEADERS).json()["deletionUndo"]
    client.portal.call(worker.cleanup)
    response = client.post(
        base + "/deletion/undo",
        json={"deletionId": offer["deletionId"]},
        headers=HEADERS,
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "cancelled"
    assert client.get(base + "/invocation").status_code == 410
    assert client.get(base + "/run-yaml").status_code == 410


def test_undo_dismiss_and_cleanup_share_one_lifecycle_transition(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Concurrent Undo, dismissal and cleanup never delete a successfully restored result.

    Args:
        model_boundary: Real model execution and HTTP composition.
        store: Isolated store whose transactions share the lifecycle lock.
    """
    client, worker, _ = model_boundary
    run = submit(client, model_request(client))
    assert client.portal.call(worker.run_once)
    identifier = run["jobId"]
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    deleted = store.cancel(identifier, owner, delete=True, undo_seconds=30)
    barrier = Barrier(3)

    def compete(action: str) -> str:
        """Run one lifecycle operation after all race participants are ready.

        Args:
            action: Undo, dismiss or gather cleanup candidates.

        Returns:
            Resulting job status, rejection code, or cleanup marker.
        """
        barrier.wait(timeout=5)
        try:
            if action == "cleanup":
                store.cleanup_candidates()
                return action
            return store.resolve_deletion(
                identifier, owner, deleted["deletion_id"], action == "undo"
            )["status"]
        except ProcessingError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=3) as pool:
        outcomes = list(pool.map(compete, ("undo", "dismiss", "cleanup")))
    assert outcomes[0] in {"ready", "undo_expired"}
    assert outcomes[1] in {"ready", "deleted"}
    assert outcomes[2] == "cleanup"
    client.portal.call(worker.cleanup)
    current = client.get(f"/api/processing/jobs/{identifier}").json()
    assert current["status"] == ("ready" if outcomes[0] == "ready" else "deleted")
    if current["status"] == "ready":
        assert client.get(current["result"]["url"]).status_code == 200


@pytest.mark.parametrize("rejection", ["owner", "origin", "identity", "body", "action"])
def test_model_undo_requires_owner_origin_and_exact_deletion(
    model_boundary: Any, rejection: str
) -> None:
    """Reject forged or stale Undo requests without changing the deletion hold.

    Args:
        model_boundary: Real model HTTP and worker composition.
        rejection: External contract violation to exercise.
    """
    client, worker, _ = model_boundary
    run = submit(client, model_request(client))
    base = f"/api/processing/jobs/{run['jobId']}"
    assert client.delete(base + "?undo=true", headers=HEADERS).status_code == 409
    assert client.portal.call(worker.run_once)
    offer = client.delete(base + "?undo=true", headers=HEADERS).json()["deletionUndo"]
    cookie = client.cookies.get(COOKIE)
    if rejection == "owner":
        client.cookies.clear()
    body = {
        "deletionId": uuid4().hex if rejection == "identity" else offer["deletionId"]
    }
    if rejection == "body":
        body["path"] = "/anything"
    headers = {
        **HEADERS,
        **({"Origin": "https://elsewhere.test"} if rejection == "origin" else {}),
    }
    action = "unknown" if rejection == "action" else "undo"
    response = client.post(base + f"/deletion/{action}", json=body, headers=headers)
    assert (
        response.status_code
        == {"owner": 404, "origin": 403, "identity": 409, "body": 422, "action": 422}[
            rejection
        ]
    ), response.text
    client.cookies.set(COOKIE, cookie)
    assert client.get(base).json()["deletionUndo"] == offer


@pytest.mark.parametrize("state", ["queued", "expired", "deleted", "details_expired"])
def test_model_renewal_rejects_unavailable_runs(
    model_boundary: Any, store: PostgresJobStore, state: str
) -> None:
    """Reject renewal of a pending, deleted or expired model run.

    Args:
        model_boundary: Real HTTP, worker and lifecycle composition.
        store: Isolated PostgreSQL store.
        state: Lifecycle state that prevents renewal.
    """
    client, worker, _ = model_boundary
    run = submit(client, model_request(client))
    base = f"/api/processing/jobs/{run['jobId']}"
    if state != "queued":
        assert client.portal.call(worker.run_once)
    if state == "deleted":
        assert client.delete(base, headers=HEADERS).status_code == 200
    if state in {"expired", "details_expired"}:
        column = "expires_at" if state == "expired" else "metadata_expires_at"
        with psycopg.connect(store.conninfo) as connection:
            connection.execute(
                psycopg.sql.SQL(
                    "UPDATE processing.jobs SET {}=now()-interval '1 second' WHERE id=%s"
                ).format(psycopg.sql.Identifier(column)),
                (run["jobId"],),
            )
    response = client.post(base + "/renew", headers=HEADERS)
    assert response.status_code == 409, response.text


def test_model_run_edits_require_current_access(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Keep a completed run unchanged across denied renewals and a revoked rename.

    Args:
        model_boundary: Real HTTP, worker and lifecycle composition.
        store: PostgreSQL store used to verify the original label and expiry.
    """
    from unittest.mock import AsyncMock

    client, worker, service = model_boundary
    identifier = submit(client, model_request(client))["jobId"]
    assert client.portal.call(worker.run_once)
    base = f"/api/processing/jobs/{identifier}"
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    before = store.get(identifier, owner)

    def assert_run_unchanged() -> None:
        """Check that a rejected operation left the stored name and expiry intact."""
        after = store.get(identifier, owner)
        assert (after["presentation"], after["expires_at"]) == (
            before["presentation"],
            before["expires_at"],
        )

    other_origin = {**HEADERS, "Origin": "https://elsewhere.test"}
    assert client.post(base + "/renew", headers=other_origin).status_code == 403
    assert_run_unchanged()
    with TestClient(client.app, base_url="https://testserver") as stranger:
        assert stranger.post(base + "/renew", headers=HEADERS).status_code == 404
    assert_run_unchanged()

    service.catalog_lookup = AsyncMock(return_value=None)
    response = client.patch(
        base + "/name", json={"label": "Unavailable"}, headers=HEADERS
    )
    assert response.status_code == 403
    assert_run_unchanged()
    assert client.post(base + "/renew", headers=HEADERS).status_code == 403
    assert_run_unchanged()


def test_model_renewal_serializes_with_delete_and_cleanup(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Concurrent renewals do not stack weeks and deletion cannot be reversed.

    Args:
        model_boundary: Real model execution and HTTP composition.
        store: Isolated store sharing the same transaction lock across callers.
    """
    client, worker, _ = model_boundary
    run = submit(client, model_request(client))
    assert client.portal.call(worker.run_once)
    identifier = run["jobId"]
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET expires_at=now()+interval '1 minute',metadata_expires_at=now()+interval '1 minute' WHERE id=%s",
            (identifier,),
        )
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(
                lambda _: store.extend_result_lifetime(identifier, owner, 7 * 86400),
                range(4),
            )
        )
    with psycopg.connect(store.conninfo) as connection:
        remaining = connection.execute(
            "SELECT expires_at-clock_timestamp() FROM processing.jobs WHERE id=%s",
            (identifier,),
        ).fetchone()[0]
    assert timedelta(days=7, seconds=-10) < remaining <= timedelta(days=7)
    assert all(row["expires_at"] == row["metadata_expires_at"] for row in results)
    barrier = Barrier(3)

    def compete(action: str) -> str:
        """Release one lifecycle operation at the shared race boundary.

        Args:
            action: Renew, delete or find expired results.

        Returns:
            The completed action, or its classified lifecycle rejection.
        """
        barrier.wait(timeout=5)
        try:
            if action == "renew":
                store.extend_result_lifetime(identifier, owner, 7 * 86400)
            elif action == "delete":
                store.cancel(identifier, owner, True)
            else:
                store.cleanup_candidates()
            return action
        except ProcessingError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=3) as pool:
        outcomes = list(pool.map(compete, ("renew", "delete", "cleanup")))
    assert outcomes[0] in {"renew", "result_unavailable"}
    assert outcomes[1:] == ["delete", "cleanup"]
    assert store.get(identifier, owner)["status"] == "deleted"
    with pytest.raises(ProcessingError, match="completed run"):
        store.extend_result_lifetime(identifier, owner, 7 * 86400)
    client.portal.call(worker.cleanup)


def test_ordinary_clip_retention_and_renewal_boundary_are_unchanged(
    boundary: Any, store: PostgresJobStore
) -> None:
    """Keep ordinary raster downloads on their configured lifetime without model renewal.

    Args:
        boundary: Real raster clip HTTP and worker fixture.
        store: Isolated PostgreSQL store.
    """
    client, worker, _, _, _ = boundary
    response = client.post(
        "/api/processing/raster-clips",
        json={**clip_inputs(client), "requestId": uuid4().hex},
        headers=HEADERS,
    )
    assert response.status_code == 202, response.text
    identifier = response.json()["jobId"]
    assert client.portal.call(worker.run_once)
    with psycopg.connect(store.conninfo) as connection:
        captured, remaining = connection.execute(
            "SELECT result_ttl_seconds,expires_at-clock_timestamp() FROM processing.jobs WHERE id=%s",
            (identifier,),
        ).fetchone()
    assert captured is None
    assert (
        timedelta(seconds=store.limits.result_ttl_seconds - 10)
        < remaining
        <= timedelta(seconds=store.limits.result_ttl_seconds)
    )
    assert (
        client.post(
            f"/api/processing/jobs/{identifier}/renew", headers=HEADERS
        ).status_code
        == 409
    )


def test_application_starts_with_model_hydrology_without_registration(
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    store: PostgresJobStore,
) -> None:
    """Start the application with hydrology configured in its installed model YAML.

    Args:
        configured_environment: Complete application environment without production credentials.
        version_file_path: Isolated application version file.
        tmp_path: Empty mounted-source directory and private output storage.
        monkeypatch: Set deployment paths and the disposable database connection.
        store: Migrated disposable PostgreSQL store supplied by the guarded test fixture.
    """
    from eolab_app.main import create_app

    sources = tmp_path / "sources"
    sources.mkdir()
    for parameter, variable in (
        ("host", "PGHOST"),
        ("port", "PGPORT"),
        ("dbname", "PGDATABASE"),
        ("user", "PGUSER"),
        ("password", "PGPASSWORD"),
    ):
        monkeypatch.setenv(
            variable, psycopg.conninfo.conninfo_to_dict(store.conninfo)[parameter]
        )
    monkeypatch.delenv("PREPARED_HYDROLOGY_DIRECTORY", raising=False)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(sources))
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(tmp_path / "private"))
    with TestClient(create_app(version_file_path)) as client:
        assert client.get("/healthz").status_code == 200
        response = client.get("/api/processing/models")
        assert response.status_code == 200
        model = next(
            item
            for item in response.json()["models"]
            if item["id"] == "downstream-beneficiaries"
        )
        assert set(model["inputs"]) == {"starting_mask", "values"}
        assert set(model["steps"][0]["inputs"]["hydrology"]["value"]) == {
            "dem",
            "watersheds",
            "topology",
        }
        assert (
            "/api/processing/prepared-hydrology"
            not in client.get("/openapi.json").json()["paths"]
        )
    assert not list(sources.iterdir())


@contextmanager
def downstream_test_app(tmp_path: Path, store: Any) -> Iterator[Any]:
    """Compose downstream HTTP, real source readers, PostgreSQL and the native worker.

    Args:
        tmp_path: Isolated mounted inputs and private output storage.
        store: Disposable real Processing database.

    Yields:
        Client, worker, captured numerical request, catalog metadata and source paths.
    """
    import httpx2
    from app_support import mounted_geotiff_item
    from catalog_selection_support import FixtureCatalog
    from test_downstream_model import downstream_fixture
    from eolab_app.raster_uploads import RasterUploadStore
    from eolab_app.routes.raster_uploads import create_raster_uploads_router
    from eolab_app.upload_storage import UploadStorage
    from eolab_app.processing.artifacts import LocalJobArtifacts
    from eolab_app.processing.native_processes import create_native_process
    from eolab_app.raster.catalog import StacRasterCatalog
    from eolab_app.raster.source_authorization import CatalogRasterSourceAuthorizer
    from eolab_app.raster.sources import MountedRasterResolver
    from eolab_app.vector.models import ResolvedVectorSource
    from eolab_app.vector.sampling import VectorSamplingService

    sources, request, _ = downstream_fixture(tmp_path / "sources")
    references = {
        "values": request.values,
        "dem": request.hydrology.dem,
        "starting_mask": request.starting_mask.source,
    }
    items = {
        reference.item_id: {
            **mounted_geotiff_item(sources.rasters[name].as_uri()),
            "id": reference.item_id,
        }
        for name, reference in references.items()
    }

    def catalog_request(request: httpx2.Request) -> httpx2.Response:
        """Return authoritative fixture metadata at the ordinary STAC boundary.

        Args:
            request: Catalog Item read issued by source authorization.

        Returns:
            The selected signed source Item, without any renderer state.
        """
        return httpx2.Response(200, json=items[request.url.path.rsplit("/", 1)[-1]])

    catalog = httpx2.AsyncClient(transport=httpx2.MockTransport(catalog_request))
    authorizer = CatalogRasterSourceAuthorizer(
        StacRasterCatalog(catalog, "http://catalog"), MountedRasterResolver(tmp_path)
    )
    vectors = FixtureCatalog(
        ResolvedVectorSource(
            "mounted", "geopackage", sources.network.path, "data", "watersheds"
        )
    )
    reader = VectorSamplingService(vectors, vectors)
    artifacts = LocalJobArtifacts(tmp_path / "artifacts")
    artifacts.initialize()
    uploads = UploadStorage(tmp_path / "uploads")
    uploads.initialize()
    slots = store.request_slots()
    native = create_native_process(store.limits)
    worker = worker_module.ProcessingWorker(
        authorizer,
        store,
        artifacts,
        store.limits,
        areas=reader,
        native=native,
        upload_storage=uploads,
    )
    definitions = []
    for document in ModelRegistry.load_installed().list_models():
        document.pop("definitionSha256")
        document.pop("previousDefinitionSha256", None)
        document.pop("equivalentDefinitionSha256", None)
        if document["id"] == "downstream-beneficiaries":
            document["steps"][0]["inputs"]["hydrology"] = {
                "value": request.hydrology.model_dump(mode="json", by_alias=True)
            }
        definitions.append(ModelDefinition.model_validate(document))

    async def lookup(collection: str, identifier: str) -> dict[str, Any]:
        """Return the live fixture policy for an admitted catalog item.

        Args:
            collection: Catalog collection being checked.
            identifier: Catalog item ID recorded by the recipe.

        Returns:
            The registered raster item, or the public policy for a configured vector.
        """
        return items.get(identifier) or await public_fixture_item(
            collection, identifier
        )

    service = ProcessingService(
        store,
        artifacts,
        model_authorizer=authorizer,
        catalog_lookup=lookup,
        model_registry=ModelRegistry(tuple(definitions)),
        upload_storage=uploads,
    )
    from eolab_app.catalog_keys import CatalogKeyStore
    from eolab_app.routes.catalog_permissions import CatalogPermissionMiddleware

    app = FastAPI()
    app.add_middleware(
        CatalogPermissionMiddleware, keys=CatalogKeyStore(store.conninfo)
    )
    app.include_router(create_processing_router(service))
    app.include_router(create_raster_uploads_router(RasterUploadStore(uploads, slots)))
    with TestClient(app, base_url="https://testserver") as client:
        try:
            yield client, worker, request, items, sources
        finally:
            client.portal.call(slots.close)
            client.portal.call(native.close)
            client.portal.call(catalog.aclose)


@pytest.fixture
def downstream_boundary(tmp_path: Path, store: PostgresJobStore) -> Iterator[Any]:
    """Provide the downstream HTTP and worker boundary for native routing tests.

    Args:
        tmp_path: Temporary source and result directory.
        store: Disposable Processing database.

    Yields:
        The test client, native worker, bound inputs, catalog items and source paths.
    """
    pytest.importorskip("ecoshard.geoprocessing.routing")
    with downstream_test_app(tmp_path, store) as boundary:
        yield boundary


def test_downstream_admits_analysis_using_configured_watersheds(
    tmp_path: Path, store: PostgresJobStore
) -> None:
    """Queue downstream statistics on a values raster whose original pixels require a key.

    Args:
        tmp_path: Temporary mounted raster sources.
        store: Real worker queue exposing the immutable input permissions.
    """
    from eolab_app.catalog.folder_access import FolderRule, RULES_KEY

    with downstream_test_app(tmp_path, store) as (client, _, request, items, _):
        items[request.values.item_id]["properties"][RULES_KEY] = [
            FolderRule(
                view="public", analyze="public", downloads="key_required"
            ).model_dump(mode="json")
        ]
        body = model_request(
            client,
            "downstream-beneficiaries",
            inputs={
                "starting_mask": request.starting_mask.model_dump(
                    mode="json", by_alias=True
                ),
                "values": request.values.model_dump(by_alias=True),
            },
            parameters={
                "buffer_m": 0,
                "wgs84_pixel_size": 1,
                "travel_time_pixel_size_m": 100000,
            },
        )
        job = submit(client, body)
        owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
        admitted = store.get(job["jobId"], owner)["catalog_inputs"]
        assert job["status"] == "queued"
        setup = client.get(f"/api/processing/jobs/{job['jobId']}/invocation").json()
        assert setup["datasets"] == [
            list(pair)
            for pair in dict.fromkeys(
                (use["collection"], use["item"]) for use in admitted
            )
        ]
        assert any(
            use["item"] == request.hydrology.watersheds.item_id
            and use["action"] == "analyze"
            and use.get("asset") == "data"
            for use in admitted
        )
        assert not any(
            use["item"] == request.values.item_id and use["action"] == "downloads"
            for use in admitted
        )


@pytest.mark.parametrize("change_source", [None, "private_values", "drawn_mask"])
def test_downstream_http_captures_sources_and_publishes_owned_files(
    downstream_boundary: Any, store: PostgresJobStore, change_source: str | None
) -> None:
    """A model run captures catalog or published input identities and owns its outputs.

    Args:
        downstream_boundary: Real API, database, source and native worker composition.
        store: Disposable job store recording published file sizes and expiry.
        change_source: Use a private values raster or the drawn equivalent of the starting mask.
    """
    client, worker, request, items, sources = downstream_boundary
    values = request.values.model_dump(by_alias=True)
    if change_source == "private_values":
        parent = submit(
            client,
            model_request(
                client,
                "raster-clip",
                inputs={
                    "raster": values,
                    "area": {
                        "kind": "selectedArea",
                        "selectedBounds": {
                            "west": 0,
                            "south": 0,
                            "east": 6,
                            "north": 4,
                        },
                    },
                },
            ),
        )
        assert client.portal.call(worker.run_once)
        parent = client.get(f"/api/processing/jobs/{parent['jobId']}").json()
        assert parent["status"] == "ready", parent
        file = next(
            file
            for file in parent["artifacts"]["files"]
            if file["mediaType"] == "image/tiff"
        )
        values = {
            "kind": "runArtifact",
            "jobId": parent["jobId"],
            "artifactId": file["artifactId"],
        }
    mask = request.starting_mask.model_dump(mode="json", by_alias=True)
    documents = {}
    if change_source == "drawn_mask":
        selection, documents = drawing_input(rectangle(0.1, 0.1, 0.9, 3.9))
        mask = {"kind": "catalogSelection", "selection": selection}
    body = model_request(
        client,
        "downstream-beneficiaries",
        inputs={
            "starting_mask": mask,
            "values": values,
        },
        parameters={
            "buffer_m": 0,
            "wgs84_pixel_size": 1,
            "travel_time_pixel_size_m": 100000,
        },
    )
    job = submit(client, body, documents)
    identifier = job["jobId"]
    setup = client.get(f"/api/processing/jobs/{identifier}/invocation").json()
    datasets = setup["datasets"]
    assert [request.values.collection_id, request.values.item_id] in datasets
    watersheds = request.hydrology.watersheds
    assert [watersheds.collection_id, watersheds.item_id] in datasets
    assert len(datasets) == len({tuple(pair) for pair in datasets})
    pending = parse_yaml(
        client.get(f"/api/processing/jobs/{identifier}/run-yaml").content, run=True
    )
    assert pending["invocation"]["inputs"] == body["inputs"]
    assert pending["invocation"]["model"]["definition"]["steps"][0]["inputs"][
        "hydrology"
    ]["value"] == request.hydrology.model_dump(mode="json", by_alias=True)
    expected_rasters = (
        {"dem"} if change_source == "drawn_mask" else {"dem", "starting_mask"}
    )
    assert set(pending["execution"]["additionalSources"]) == expected_rasters
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{identifier}").json()
    assert ready["status"] == "ready", ready
    assert float(ready["result"]["rows"][0]["value"]) == 24
    if change_source == "drawn_mask":
        starting_file = next(
            file
            for file in ready["artifacts"]["files"]
            if file["name"] == "starting_mask"
        )
        with (
            rasterio.MemoryFile(client.get(starting_file["url"]).content) as memory,
            memory.open() as raster,
        ):
            numpy.testing.assert_array_equal(
                raster.read(1) == 1,
                numpy.tile([True, False, False, False, False, False], (4, 1)),
            )
    assert {item["name"] for item in ready["artifacts"]["files"]} == {
        "statistics",
        "coverage",
        "starting_mask",
        "provenance",
        "masked_values",
        "routing_dem_drain_3",
    }
    exported = client.get(f"/api/processing/jobs/{identifier}/run-yaml")
    RunDocument.model_validate(parse_yaml(exported.content, run=True))
    assert str(sources.rasters["dem"]) not in exported.text
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    stored = store.get(identifier, owner)
    directory = worker.artifacts.root / "results" / stored["attempt_id"]
    assert stored["reserved_bytes"] == sum(
        file.stat().st_size for file in directory.iterdir()
    )
    with psycopg.connect(store.conninfo) as connection:
        # A completed pre-upgrade run still owns the same files and result handle.
        connection.execute(
            "UPDATE processing.jobs SET spec=jsonb_set(spec,'{calculation,reservedBytes}','0') WHERE id=%s",
            (stored["job_id"],),
        )
    assert client.get(f"/api/processing/jobs/{identifier}").json() == ready
    url = ready["result"]["url"]
    downloaded = client.get(url)
    assert hashlib.sha256(downloaded.content).hexdigest() == ready["result"]["sha256"]
    client.cookies.clear()
    assert client.get(url).status_code == 404
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET expires_at=now()-interval '1 second' WHERE id=%s",
            (stored["job_id"],),
        )
    client.portal.call(worker.cleanup)
    assert not directory.exists()
    assert store.get(identifier, owner)["reserved_bytes"] == 0


def test_downstream_raster_mask_matches_across_sources(
    downstream_boundary: Any, tmp_path: Path
) -> None:
    """Compare downloaded Downstream outputs for Catalog, uploaded and run masks.

    Args:
        downstream_boundary: Processing and upload APIs with the production native worker.
        tmp_path: Mounted source directory for the shared GeoTIFF.
    """
    from app_support import mounted_geotiff_item
    from test_vector_uploads import HEADERS as UPLOAD_HEADERS

    client, worker, request, items, sources = downstream_boundary
    path = tmp_path / "binary-mask.tif"
    with rasterio.open(sources.rasters["starting_mask"]) as original:
        cells = original.read(1).astype("uint8")
        cells[0, -1] = 255
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=original.width,
            height=original.height,
            count=1,
            dtype="uint8",
            crs=original.crs,
            transform=original.transform,
            nodata=255,
        ) as mask:
            mask.write(cells, 1)
    item = mounted_geotiff_item(path.as_uri())
    items[item["id"]] = item
    catalog = {"collectionId": item["collection"], "itemId": item["id"]}
    uploaded = client.post(
        "/api/raster-uploads",
        params={"name": "Starting cells"},
        headers=UPLOAD_HEADERS,
        content=path.read_bytes(),
    )
    assert uploaded.status_code == 201, uploaded.text
    upload = {"kind": "uploadedRaster", "uploadId": uploaded.json()["id"]}

    clip = submit(
        client,
        model_request(
            client,
            "raster-clip",
            inputs={
                "raster": catalog,
                "area": {
                    "kind": "selectedArea",
                    "selectedBounds": {"west": 0, "south": 0, "east": 6, "north": 4},
                },
            },
        ),
    )
    assert client.portal.call(worker.run_once)
    parent_url = f"/api/processing/jobs/{clip['jobId']}"
    parent = client.get(parent_url).json()
    assert parent["status"] == "ready", parent
    artifact = next(
        file
        for file in parent["artifacts"]["files"]
        if file["mediaType"] == "image/tiff"
    )
    download = client.get(artifact["url"])
    assert download.status_code == 200
    with rasterio.MemoryFile(download.content) as memory, memory.open() as raster:
        numpy.testing.assert_array_equal(raster.read(1), cells)
    result = {
        "kind": "runArtifact",
        "jobId": clip["jobId"],
        "artifactId": artifact["artifactId"],
    }

    catalog_outputs = {}
    for source in (catalog, upload, result):
        body = model_request(
            client,
            "downstream-beneficiaries",
            inputs={
                "starting_mask": {"kind": "raster", "source": source},
                "values": request.values.model_dump(by_alias=True),
            },
            parameters={
                "buffer_m": 0,
                "wgs84_pixel_size": 1,
                "travel_time_pixel_size_m": 100000,
            },
        )
        run = submit(client, body)
        if source != catalog:
            with TestClient(client.app, base_url="https://testserver") as stranger:
                denied = post_model_run(stranger, body)
                assert denied.status_code == 404, denied.text
                if source == upload:
                    assert denied.json()["detail"]["code"] == "source_unavailable"
        if source == upload:
            removed = client.delete(
                f"/api/raster-uploads/{upload['uploadId']}", headers=UPLOAD_HEADERS
            )
            assert removed.status_code == 204, removed.text
        elif source == result:
            removed = client.delete(parent_url, headers=HEADERS)
            assert removed.status_code == 200, removed.text
        assert client.portal.call(worker.run_once)
        job = client.get(f"/api/processing/jobs/{run['jobId']}").json()
        assert job["status"] == "ready", job
        assert float(job["result"]["rows"][0]["value"]) == 24
        document = client.get(f"/api/processing/jobs/{run['jobId']}/run-yaml")
        assert document.status_code == 200, document.text
        assert (
            parse_yaml(document.content, run=True)["invocation"]["inputs"]
            == body["inputs"]
        )
        rasters = {
            file["name"]: file
            for file in job["artifacts"]["files"]
            if file["mediaType"] == "image/tiff"
        }
        assert rasters.keys() == {
            "starting_mask",
            "coverage",
            "masked_values",
            "routing_dem_drain_3",
        }
        for name, file in rasters.items():
            download = client.get(file["url"])
            assert download.status_code == 200
            with (
                rasterio.MemoryFile(download.content) as memory,
                memory.open() as raster,
            ):
                pixels = raster.read(1)
                if name == "starting_mask":
                    numpy.testing.assert_array_equal(pixels == 1, cells == 1)
                if name == "coverage":
                    numpy.testing.assert_array_equal(pixels, numpy.ones_like(cells))
                grid = (raster.crs, raster.transform, raster.dtypes, raster.nodata)
                if source == catalog:
                    catalog_outputs[name] = (pixels, grid)
                else:
                    expected_pixels, expected_grid = catalog_outputs[name]
                    numpy.testing.assert_array_equal(pixels, expected_pixels)
                    assert grid == expected_grid


@pytest.fixture
def model_boundary(boundary: Any, store: Any) -> Iterator[Any]:
    """Compose model routes over the real existing raster and worker fixture.

    Args:
        boundary: Catalog-authorized raster, native worker and artifact storage.
        store: Disposable real PostgreSQL adapter.

    Yields:
        HTTP client, worker and application service for lifecycle tests.
    """
    _, worker, _, artifacts, catalog_app = boundary
    service = ProcessingService(
        store,
        artifacts,
        model_authorizer=worker.authorizer,
        catalog_lookup=catalog_app.state.catalog_lookup,
    )
    app = FastAPI()
    app.include_router(create_processing_router(service))
    with TestClient(app, base_url="https://testserver") as client:
        yield client, worker, service


def model_request(
    client: TestClient, model_id: str = "raster-summary", **changes: Any
) -> dict[str, Any]:
    """Bind discovery metadata to the existing mounted-raster fixture.

    Args:
        client: Current browser-session client.
        model_id: Installed recipe to bind; defaults to the original summary model.
        changes: Explicit request replacements for a test case.

    Returns:
        Ready-to-submit path-free model request.
    """
    response = client.get("/api/processing/models")
    assert response.status_code == 200, response.text
    definition = next(
        item for item in response.json()["models"] if item["id"] == model_id
    )
    return {
        "requestId": uuid4().hex,
        "model": {
            key: definition[key] for key in ("id", "version", "definitionSha256")
        },
        "inputs": {
            "raster": SOURCE,
            "area": {"kind": "selectedArea", "selectedBounds": AREA},
        },
        "parameters": {},
        "label": "My model run",
        "utcOffsetMinutes": 0,
        **changes,
    }


def post_model_run(
    client: TestClient, body: dict[str, Any], documents: dict[str, bytes] | None = None
) -> httpx2.Response:
    """Post a compact invocation and any original drawing documents to the model API.

    Args:
        client: Browser session submitting the run.
        body: Invocation with opaque source references.
        documents: Newly captured source bytes keyed by their input IDs.

    Returns:
        The actual admission response, including any input or ownership error.
    """
    if not documents:
        return client.post("/api/processing/model-runs", json=body, headers=HEADERS)
    payload = b"\n".join(
        [json.dumps(body).encode(), json.dumps(list(documents)).encode(), *documents.values()]
    )
    return client.post(
        "/api/processing/model-runs/with-inputs", content=payload,
        headers={**HEADERS, "Content-Type": "application/x-ndjson"},
    )


def submit(
    client: TestClient, body: dict[str, Any], documents: dict[str, bytes] | None = None
) -> dict[str, Any]:
    """Submit through the actual same-origin HTTP boundary.

    Args:
        client: Authorized browser-session client.
        body: Model submission.
        documents: Fresh drawing inputs to send with this invocation.

    Returns:
        Accepted Processing job response.
    """
    response = post_model_run(client, body, documents)
    assert response.status_code == 202, response.text
    job = response.json()
    assert response.headers["location"] == f"/api/processing/jobs/{job['jobId']}"
    return job


def test_raster_calculator_publishes_an_owned_geotiff(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Submit, execute and download a two-binding formula through model Runs."""

    client, worker, _ = model_boundary
    body = model_request(client, "raster-calculator", label="Canopy gain")
    body["inputs"].pop("raster")
    body["inputs"]["calculation"] = {
        "layers": [
            {"alias": "a", "source": SOURCE, "resampling": "nearest"},
            {"alias": "b", "source": SOURCE, "resampling": "mean"},
            {
                "alias": "unused",
                "source": {**SOURCE, "itemId": "geotiff-" + "f" * 24},
                "resampling": "nearest",
            },
        ],
        "expression": "max(0, b - a) + 2",
        "grid": {"kind": "match", "alias": "a"},
    }
    for expression, grid_alias in [
        ("unused", "a"),
        ("area_max(unused)", "a"),
        ("a", "unused"),
    ]:
        calculation = {
            **body["inputs"]["calculation"],
            "expression": expression,
            "grid": {"kind": "match", "alias": grid_alias},
        }
        rejected = post_model_run(
            client, {**body, "inputs": {**body["inputs"], "calculation": calculation}}
        )
        assert rejected.status_code == 422
        assert rejected.json()["detail"]["code"] == "source_unavailable"

    job = submit(client, body)
    assert client.portal.call(worker.run_once)
    base = f"/api/processing/jobs/{job['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    result = ready["result"]
    assert result["validPixels"] == 6400
    download = client.get(result["url"])
    assert download.status_code == 200
    with rasterio.MemoryFile(download.content) as file, file.open() as output:
        assert output.crs.to_epsg() == 4326
        assert output.transform == rasterio.transform.from_origin(0.1, 9.9, 0.01, 0.01)
        numpy.testing.assert_array_equal(output.read(1), numpy.full((80, 80), 2.0))
    invocation = client.get(base + "/invocation")
    assert invocation.status_code == 200, invocation.text
    assert invocation.json()["inputs"] == body["inputs"]
    assert invocation.json()["datasets"] == [[SOURCE["collectionId"], SOURCE["itemId"]]]
    provenance_download = client.get(result["provenanceUrl"])
    assert provenance_download.status_code == 200, provenance_download.text
    provenance = provenance_download.json()
    # A pre-migration run retains its checked recipe, including an unused catalog alias.
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET catalog_inputs=NULL WHERE id=%s",
            (job["jobId"],),
        )
    assert client.get(result["url"]).content == download.content
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET retained_metadata=NULL WHERE id=%s",
            (job["jobId"],),
        )
    missing_inputs = client.get(result["url"])
    assert missing_inputs.status_code == 403
    assert "Run the calculation again" in missing_inputs.text
    assert provenance["grid"]["transform"] == result["grid"]["transform"]
    assert (
        provenance["inputs"]["calculation"]["expression"]
        == body["inputs"]["calculation"]["expression"]
    )
    client.cookies.clear()
    assert client.get(result["url"]).status_code == 404


@pytest.fixture
def saved_rasters(
    model_boundary: Any, tmp_path: Path
) -> tuple[RasterPinCatalog, str, list[dict[str, str]]]:
    """Admit two saved grids with different numeric values and the same dataset.

    Args:
        model_boundary: Browser, API and worker using real Processing storage.
        tmp_path: Isolated volume shared by the API and worker.

    Returns:
        Saved raster authority, owning session and two path-free references.
    """
    client, worker, service = model_boundary
    client.get("/api/processing/models")
    owner = hashlib.sha256(client.cookies[COOKIE].encode()).hexdigest()
    pins = RasterPinCatalog(tmp_path / "pins")
    service.pins = worker.pins = pins
    sources = []
    for values in ([0, 7, 8, -9999], [0, 1, -9999, -9999]):
        with pins.stage() as directory:
            write_source(
                directory / "data.tif", numpy.array([values], dtype="float32"), -9999
            )
            identifier = pins.admit(
                directory,
                PinRecord(
                    owner=owner,
                    expires=datetime.now(timezone.utc).timestamp() + 3600,
                    datasets=((SOURCE["collectionId"], SOURCE["itemId"]),),
                    metadata={"kind": "heat"},
                ),
            )
        sources.append({"kind": "pinnedRaster", "pinId": identifier})
    return pins, owner, sources


@pytest.mark.parametrize(
    ("include_catalog", "expression", "expected"),
    [
        (False, "sum_available((a>=5),(b>=1))", [0, 2, 1, numpy.nan]),
        (True, "b + c", [0, 2, numpy.nan, numpy.nan]),
    ],
)
def test_calculator_retains_saved_heat_map_inputs(
    include_catalog: bool,
    expression: str,
    expected: list[float],
    model_boundary: Any,
    saved_rasters: tuple[RasterPinCatalog, str, list[dict[str, str]]],
    store: PostgresJobStore,
) -> None:
    """Read exact saved counts, zero and NoData after both originals disappear.

    Args:
        include_catalog: Add the original Catalog grid as a third input.
        expression: Compare saved counts or use one as the grid for a mixed calculation.
        expected: Raw cell values in the saved grid.
        model_boundary: Browser, worker and Processing service.
        saved_rasters: Two distinct private rasters from the same source dataset.
        store: Disposable database retaining the accepted inputs.
    """
    client, worker, service = model_boundary
    pins, owner, sources = saved_rasters
    layers = {"a": sources[0], "b": sources[1]}
    if include_catalog:
        layers["c"] = SOURCE
    body = model_request(
        client,
        "raster-calculator",
        label="Heat map",
        inputs={
            "calculation": {
                "layers": [
                    {"alias": alias, "source": source, "resampling": "overview"}
                    for alias, source in layers.items()
                ],
                "expression": expression,
                "grid": {"kind": "match", "alias": "a"},
            },
            "area": {
                "kind": "selectedArea",
                "selectedBounds": {
                    "west": 0.0001,
                    "south": 9.9901,
                    "east": 0.0399,
                    "north": 9.9999,
                },
            },
        },
    )
    job = submit(client, body)
    tokens = store.active_input_uploads()
    assert len(tokens) == 2
    for source in sources:
        pins.remove_private(source["pinId"], owner)
    assert submit(client, body)["jobId"] == job["jobId"]
    assert post_model_run(client, {**body, "requestId": uuid4().hex}).status_code == 404
    client.portal.call(service.reconcile_upload_inputs)
    worker.pins = RasterPinCatalog(pins.root)
    assert client.portal.call(worker.run_once)
    base = f"/api/processing/jobs/{job['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    with (
        rasterio.MemoryFile(client.get(ready["result"]["url"]).content) as memory,
        memory.open() as raster,
    ):
        numpy.testing.assert_array_equal(raster.read(1), [expected])
    invocation = client.get(base + "/invocation").json()
    assert invocation["inputs"] == body["inputs"]
    assert invocation["datasets"] == [[SOURCE["collectionId"], SOURCE["itemId"]]]
    document = client.get(base + "/run-yaml")
    exported = parse_yaml(document.content, run=True)
    recorded = exported["execution"]["additionalSources"]
    assert recorded["a"]["sourceSignature"] != recorded["b"]["sourceSignature"]
    assert all(token not in document.text for token in tokens)
    client.portal.call(service.reconcile_upload_inputs)
    assert not store.active_input_uploads()
    assert not list(pins.root.rglob("*.tif"))


def test_saved_raster_permissions_follow_direct_downloads_and_model_results(
    model_boundary: Any,
    saved_rasters: tuple[RasterPinCatalog, str, list[dict[str, str]]],
    boundary: Any,
) -> None:
    """Require analysis for model clips and download access for direct map clips.

    Args:
        model_boundary: Model routes, worker and service.
        saved_rasters: Saved grids used by a model and a download.
        boundary: Original Catalog data and current access policy.
    """
    from app_support import mounted_geotiff_item
    from eolab_app.catalog.folder_access import FolderRule, RULES_KEY

    client, worker, _ = model_boundary
    pins, owner, sources = saved_rasters
    source = sources[0]
    item = mounted_geotiff_item(boundary[2].as_uri())
    rule = FolderRule(view="public", analyze="public", downloads="disabled").model_dump(
        mode="json"
    )
    item["assets"]["data"][RULES_KEY] = [rule]
    boundary[4].state.additional_raster_items[item["id"]] = item
    body = model_request(
        client,
        "raster-clip",
        inputs={
            "raster": source,
            "area": {
                "kind": "selectedArea",
                "selectedBounds": {
                    "west": 0.0001,
                    "south": 9.9901,
                    "east": 0.0399,
                    "north": 9.9999,
                },
            },
        },
    )
    with TestClient(client.app, base_url="https://testserver") as visitor:
        assert post_model_run(visitor, body).status_code == 404
        with pins.sharing([source["pinId"]], owner) as published:
            shared = {"kind": "pinnedRaster", "pinId": published[source["pinId"]]}
        public_body = {**body, "inputs": {**body["inputs"], "raster": shared}}
        accepted = submit(visitor, public_body)
        assert client.portal.call(worker.run_once)
        url = f"/api/processing/jobs/{accepted['jobId']}"
        completed = visitor.get(url).json()
        assert completed["status"] == "ready", completed
        assert client.get(url).status_code == 404
        download = visitor.get(completed["result"]["url"])
        with rasterio.MemoryFile(download.content) as memory, memory.open() as raster:
            numpy.testing.assert_array_equal(raster.read(1), [[0, 7, 8, -9999]])
        route = "/api/processing/raster-clips"
        clip = {"source": source, "wholeRaster": True, "requestId": uuid4().hex}
        assert client.post(route, json=clip, headers=HEADERS).status_code == 403
        rule["downloads"] = "public"
        direct = client.post(route, json=clip, headers=HEADERS)
        assert direct.status_code == 202, direct.text
        assert client.portal.call(worker.run_once)
        direct_url = f"/api/processing/jobs/{direct.json()['jobId']}"
        ready = client.get(direct_url).json()
        assert ready["status"] == "ready", ready
        file = client.get(ready["result"]["url"])
        assert f"{source['pinId']}-clip.tif" in file.headers["content-disposition"]
        rule["downloads"] = "disabled"
        assert client.get(direct_url).status_code == 403
        assert visitor.get(url).status_code == 200
        rule["analyze"] = "disabled"
        assert post_model_run(client, body).status_code == 403
        assert visitor.get(url).status_code == 403
        assert visitor.get(completed["result"]["url"]).status_code == 403


def test_saved_raster_statistics_isolate_cached_values_and_reject_expired_inputs(
    model_boundary: Any,
    saved_rasters: tuple[RasterPinCatalog, str, list[dict[str, str]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cache by immutable pin identity and check access before every reuse.

    Args:
        model_boundary: Processing endpoints and worker using real private storage.
        saved_rasters: Two saved results from the same Catalog dataset.
        monkeypatch: Advance only the saved raster clock beyond expiry.
    """
    client, worker, service = model_boundary
    pins, owner, sources = saved_rasters
    route = "/api/processing/raster-calculations"
    for index, expected, hit in ((0, 15, False), (1, 1, False), (0, 15, True)):
        body = {
            "requestId": uuid4().hex,
            "sources": {"a": sources[index]},
            "wholeRaster": True,
            "calculations": [{"label": "Total", "expression": "sum(a)"}],
        }
        if hit:
            batch = client.post(
                route + "/batch", json={"items": [body]}, headers=HEADERS
            )
            assert batch.status_code == 200, batch.text
            job = batch.json()["items"][0]["job"]
        else:
            response = client.post(route, json=body, headers=HEADERS)
            assert response.status_code == 202, response.text
            job = response.json()
        assert client.portal.call(worker.run_once)
        result = client.get(f"/api/processing/jobs/{job['jobId']}").json()
        assert result["status"] == "ready", result
        assert float(result["result"]["rows"][0]["value"]) == expected
        assert result["result"]["cacheHit"] is hit
    with TestClient(client.app, base_url="https://testserver") as foreign:
        assert foreign.post(route, json=body, headers=HEADERS).status_code == 404
    run = model_request(
        client, inputs={"raster": sources[1], "area": {"kind": "wholeRaster"}}
    )
    queued = submit(client, run)
    deadline = pins.read(sources[0]["pinId"], owner).expires
    with monkeypatch.context() as clock:
        from unittest.mock import Mock

        clock.setattr(
            "eolab_app.catalog.raster_pins.time",
            Mock(time=lambda: deadline + 60, monotonic=lambda: 1),
        )
        body["requestId"] = uuid4().hex
        assert client.post(route, json=body, headers=HEADERS).status_code == 404
        pins.sweep()
    client.portal.call(service.reconcile_upload_inputs)
    assert len(list(pins.root.rglob("*.tif"))) == 1
    cancel = client.post(
        f"/api/processing/jobs/{queued['jobId']}/cancel", headers=HEADERS
    )
    assert cancel.status_code == 202
    client.portal.call(service.reconcile_upload_inputs)
    assert not list(pins.root.rglob("*.tif"))


def test_heat_map_counts_catalog_rasters_and_the_selected_observation(
    model_boundary: Any,
    boundary: Any,
    era5_archive: Path,
) -> None:
    """Check heat-map counts, NoData and the selected date in the exported run.

    Args:
        model_boundary: Model API and worker backed by disposable PostgreSQL.
        boundary: Mounted source directory and mock STAC transport used by that worker.
        era5_archive: A real temporal archive with more than one admitted observation.
    """
    from eolab_app.catalog.folder_access import FolderRule, RULES_KEY

    client, worker, _ = model_boundary
    root = era5_archive.parent
    transform = rasterio.transform.from_origin(-0.375, 0.125, 0.25, 0.25)
    static_sources = []
    for name, values in (
        ("footprint", [12.5, 4, 17, 14, 8]),
        ("flood", [20, 11, 9, 12, 20]),
    ):
        path = write_source(
            root / f"{name}.tif",
            numpy.array([values], dtype="float32"),
            transform=transform,
        )
        item = build_stac_item(root, path)
        static_sources.append(
            {"collectionId": item["collection"], "itemId": item["id"]}
        )
    populate_month(era5_archive, TEMPERATURE, (1, 20, 3))
    scanner, writer = create_scanner(root)
    writer.write_session.stamp_temporal_items = True
    assert client.portal.call(scan, scanner)["errors"] == []
    boundary[4].state.additional_raster_items.update(
        (item_id, item) for (_, item_id), item in writer.write_session.items.items()
    )
    observation = {
        "collectionId": ITEM_KEY[0],
        "itemId": ITEM_KEY[1],
        "variable": TEMPERATURE,
        "time": "2000-02-01T01:00:00Z",
    }
    body = model_request(
        client,
        "raster-calculator",
        label="Heat map",
        inputs={
            "calculation": {
                "layers": [
                    {"alias": f"r{i}", "source": source, "resampling": "nearest"}
                    for i, source in enumerate([*static_sources, observation])
                ],
                "expression": "((r0>=12.5)+((r1>=10.22)+(r2>=12.02)))",
                "grid": {
                    "kind": "custom",
                    "crs": "EPSG:3857",
                    "pixelSize": [5000, 5000],
                },
            },
            "area": {
                "kind": "selectedArea",
                "selectedBounds": {
                    "west": -0.375,
                    "east": 0.875,
                    "south": -0.12,
                    "north": 0.12,
                },
            },
        },
    )
    job = submit(client, body)
    assert client.portal.call(worker.run_once)
    base = f"/api/processing/jobs/{job['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    download = client.get(ready["result"]["url"])
    assert download.status_code == 200
    with rasterio.MemoryFile(download.content) as memory, memory.open() as raster:
        assert raster.crs.to_epsg() == 3857
        x, y = project_coordinates(4326, 3857, [-0.25, 0, 0.25, 0.5, 0.75], [0] * 5)
        numpy.testing.assert_array_equal(
            [cell[0] for cell in raster.sample(zip(x, y))], [3, 2, 2, 3, numpy.nan]
        )
    exported = parse_yaml(client.get(base + "/run-yaml").content, run=True)
    RunDocument.model_validate(exported)
    assert exported["invocation"]["inputs"] == body["inputs"]
    assert set(exported["execution"]["additionalSources"]) == {"r0", "r1", "r2"}

    # Match the full blocks submitted by the map and repeat in a new browser session.
    path = root / "tiles.sqlite"
    worker.aggregate_limits = replace(worker.aggregate_limits, tile_cache_path=path)
    west_east, south_north = project_coordinates(
        3857, 4326, [-80000, 80000], [-80000, 80000]
    )
    body["inputs"]["area"]["selectedBounds"] = {
        "west": west_east[0],
        "east": west_east[1],
        "south": south_north[0],
        "north": south_north[1],
    }
    previous = None
    # The map may reuse overview counts across sessions, never a native calculation.
    for method in ("nearest", "nearest", "overview", "overview"):
        for layer in body["inputs"]["calculation"]["layers"]:
            layer["resampling"] = method
        body["requestId"] = uuid4().hex
        run = submit(client, body)
        assert client.portal.call(worker.run_once)
        completed = client.get(f"/api/processing/jobs/{run['jobId']}").json()
        assert completed["status"] == "ready", completed
        url = completed["result"]["url"]
        with (
            rasterio.MemoryFile(client.get(url).content) as memory,
            memory.open() as raster,
        ):
            numpy.testing.assert_array_equal(
                [cell[0] for cell in raster.sample(zip(x, y))], [3, 2, 2, 3, numpy.nan]
            )
        with closing(sqlite3.connect(path)) as db:
            entries = db.execute(
                "SELECT key, expires, used FROM tiles ORDER BY used DESC"
            ).fetchall()
        assert len(entries) == (1 if method == "nearest" else 2)
        identity, expiry, used = entries[0]
        if previous is not None and method == previous[3]:
            # Hits update recency without publishing another tile or extending expiry.
            assert (identity, expiry) == previous[:2]
            assert used > previous[2]
        previous = (identity, expiry, used, method)
        client.cookies.clear()
        assert client.get(url).status_code == 404

    # Extend the map block beyond the last static pixel. Only flood
    # meets its cutoff at 0.75 degrees, and all inputs are missing at 1 degree.
    body["inputs"]["area"]["selectedBounds"]["east"] = 1.125
    formula = "sum_available((r0>=12.5),(r1>=10.22),(r2>=12.02))"
    body["inputs"]["calculation"]["expression"] = formula
    # Allow analysis of the primary raster while protecting original downloads.
    protected = boundary[4].state.additional_raster_items[static_sources[1]["itemId"]]
    protected["properties"]["title"] = "Flood"
    file_rule = FolderRule(
        view="public", analyze="public", downloads="disabled"
    ).model_dump(mode="json")
    protected["assets"]["data"][RULES_KEY] = [file_rule]
    body["requestId"] = uuid4().hex
    run = submit(client, body)
    assert client.portal.call(worker.run_once)
    base = f"/api/processing/jobs/{run['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    with (
        rasterio.MemoryFile(client.get(ready["result"]["url"]).content) as memory,
        memory.open() as raster,
    ):
        x, y = project_coordinates(4326, 3857, [-0.25, 0, 0.25, 0.5, 0.75, 1], [0] * 6)
        assert raster.bounds.right > x[-1]
        numpy.testing.assert_array_equal(
            [cell[0] for cell in raster.sample(zip(x, y))], [3, 2, 2, 3, 1, numpy.nan]
        )
    exported = parse_yaml(client.get(base + "/run-yaml").content, run=True)
    RunDocument.model_validate(exported)
    assert exported["invocation"]["inputs"] == body["inputs"]
    policy = exported["execution"]["numericalPolicy"]
    assert policy["missingValues"] == "sum_available_terms"

    observation["time"] = "2000-02-01T09:00:00Z"
    body["requestId"] = uuid4().hex
    unavailable = post_model_run(client, body)
    assert unavailable.status_code == 422
    assert unavailable.json()["detail"]["code"] == "source_unavailable"

    # Losing the right to analyze a primary file blocks even a completed count.
    file_rule["analyze"] = "disabled"
    denied = client.get(base)
    assert denied.status_code == 403
    assert denied.json()["detail"] == {
        "code": "catalog_permission_denied",
        "message": "Flood · Analysis is disabled for this dataset.",
    }
    assert client.get(ready["result"]["url"]).status_code == 403


def test_heat_map_permissions_follow_the_calculation_and_its_parent(
    model_boundary: Any, boundary: Any
) -> None:
    """Run formulas and clips with analysis access and recheck their sources on reuse.

    Args:
        model_boundary: Model routes, worker and disposable job storage.
        boundary: Catalog record and mounted raster used by the worker.
    """

    from unittest.mock import Mock

    from app_support import mounted_geotiff_item
    from eolab_app.catalog.folder_access import FolderRule, RULES_KEY
    from eolab_app.catalog_keys import SESSION_COOKIE
    from eolab_app.routes.catalog_permissions import CatalogPermissionMiddleware

    _, worker, service = model_boundary
    _, _, source, _, catalog = boundary
    item = mounted_geotiff_item(source.as_uri())
    item["properties"]["title"] = "Land (solution A)"
    item["properties"][RULES_KEY] = [
        FolderRule(groups=("land",), downloads="disabled").model_dump(mode="json")
    ]
    catalog.state.additional_raster_items[SOURCE["itemId"]] = item
    keys = Mock()
    keys.active_groups.return_value = frozenset({"land"})
    app = FastAPI()
    app.add_middleware(CatalogPermissionMiddleware, keys=keys)
    app.include_router(create_processing_router(service))
    with TestClient(app, base_url="https://testserver") as client:
        client.cookies.set(SESSION_COOKIE, "a" * 43)
        layer = {"alias": "r0", "source": SOURCE, "resampling": "overview"}
        calculation = {
            "layers": [layer],
            "expression": "(r0>=-1)",
            "grid": {"kind": "custom", "crs": "EPSG:3857", "pixelSize": [5000, 5000]},
        }
        body = model_request(
            client,
            "raster-calculator",
            label="Heat map",
            inputs={
                "calculation": calculation,
                "area": {"kind": "selectedArea", "selectedBounds": AREA},
            },
        )
        # A calculation can save the original values, but the map download still needs permission.
        standard = {
            "layers": [{"alias": "a", "source": SOURCE, "resampling": "nearest"}],
            "expression": "a*a",
            "grid": {"kind": "match", "alias": "a"},
        }
        squared = submit(
            client,
            model_request(
                client,
                "raster-calculator",
                inputs={"calculation": standard, "area": body["inputs"]["area"]},
            ),
        )
        assert client.portal.call(worker.run_once)
        square_url = f"/api/processing/jobs/{squared['jobId']}"
        square = client.get(square_url).json()
        assert square["status"] == "ready", square
        with (
            rasterio.open(source) as original,
            rasterio.MemoryFile(client.get(square["result"]["url"]).content) as memory,
            memory.open() as raster,
        ):
            expected = original.read(1, window=original.window(*raster.bounds))
            numpy.testing.assert_array_equal(
                raster.read(1), expected.astype(float) ** 2
            )
        clip = submit(client, model_request(client, "raster-clip"))
        assert client.portal.call(worker.run_once)
        clipped = client.get(f"/api/processing/jobs/{clip['jobId']}").json()
        assert client.get(clipped["result"]["url"]).status_code == 200
        denied = client.post(
            "/api/processing/raster-clips",
            json={**clip_inputs(client), "requestId": uuid4().hex},
            headers=HEADERS,
        )
        assert denied.status_code == 403
        assert denied.json()["detail"]["message"] == (
            "Land (solution A) · Downloads are disabled for this dataset."
        )

        parent = submit(client, body)
        assert client.portal.call(worker.run_once)
        status = client.get(f"/api/processing/jobs/{parent['jobId']}").json()
        assert status["status"] == "ready", status
        result = next(f for f in status["artifacts"]["files"] if f["role"] == "result")
        edited = {**layer, "alias": "r1"}
        first = {**layer, "resampling": "nearest"}
        previous = {
            "kind": "runArtifact",
            "jobId": parent["jobId"],
            "artifactId": result["artifactId"],
        }
        prior_count = {**first, "source": previous}
        update = "sum_available(r0,(r1<=5000)-(r1>=-1))"
        for layers, expression in (
            ([layer], "r0"),
            ([layer, edited], "sum_available(r0>=1,r1)"),
            ([first, edited], update),
            ([prior_count, edited], "sum_available(r0,r1-(r1>=-1))"),
        ):
            calculation["layers"] = layers
            calculation["expression"] = expression
            accepted = post_model_run(
                client, {**body, "requestId": uuid4().hex, "viewOnly": True}
            )
            assert accepted.status_code == 202, accepted.text
            assert client.portal.call(worker.run_once)

        calculation["layers"] = [prior_count, edited]
        calculation["expression"] = update
        child = submit(client, {**body, "requestId": uuid4().hex})
        assert client.portal.call(worker.run_once)
        url = f"/api/processing/jobs/{child['jobId']}"
        ready = client.get(url).json()
        assert ready["status"] == "ready", ready
        with (
            rasterio.MemoryFile(client.get(ready["result"]["url"]).content) as memory,
            memory.open() as raster,
        ):
            x, y = project_coordinates(4326, 3857, [0.5, 0.5], [9.8, 9.2])
            numpy.testing.assert_array_equal(
                [cell[0] for cell in raster.sample(zip(x, y))], [1, 0]
            )
        keys.active_groups.return_value = frozenset()
        assert client.get(square_url).status_code == 403
        assert client.get(square["result"]["url"]).status_code == 403
        denied = client.get(url)
        assert denied.status_code == 403
        assert denied.json()["detail"]["message"] == (
            "Land (solution A) · An access key is required for analysis."
        )
        rule = item["properties"][RULES_KEY][0]
        rule.update(groups=["admins", "land"], admin_group="admins", analyze="disabled")
        keys.active_groups.return_value = frozenset({"land"})
        assert client.get(square_url).status_code == 403
        keys.active_groups.return_value = frozenset({"admins"})
        direct = client.post(
            "/api/processing/raster-clips",
            json={**clip_inputs(client), "requestId": uuid4().hex},
            headers=HEADERS,
        )
        assert direct.status_code == 202, direct.text
        assert client.portal.call(worker.run_once)
        download = client.get(f"/api/processing/jobs/{direct.json()['jobId']}").json()
        assert download["status"] == "ready", download
        assert client.get(download["result"]["url"]).status_code == 200
        keys.active_groups.return_value = frozenset({"land"})
        assert client.get(download["result"]["url"]).status_code == 403


@pytest.mark.parametrize("dependency", ["pyflwdir", "numba", "llvmlite"])
def test_model_worker_rejects_changed_routing_dependencies(
    model_boundary: Any, monkeypatch: pytest.MonkeyPatch, dependency: str
) -> None:
    """Reject an accepted run when the worker's routing dependency version differs.

    Args:
        model_boundary: Real model HTTP routes, database and worker.
        monkeypatch: Change installed-version metadata between admission and execution.
        dependency: Routing engine or compiler package whose version has changed.
    """
    client, worker, _ = model_boundary
    run = submit(client, model_request(client))
    installed_version = model_runs.version

    def changed_version(package: str) -> str:
        """Report a changed installation for just the selected dependency.

        Args:
            package: Distribution name requested by the implementation fingerprint.

        Returns:
            Different version text for the selected package, or its real version.
        """
        current = installed_version(package)
        return current + "+changed" if package == dependency else current

    try:
        with monkeypatch.context() as versions:
            versions.setattr(model_runs, "version", changed_version)
            model_runs.compute_implementation_checksum.cache_clear()
            assert client.portal.call(worker.run_once)
            result = client.get(f"/api/processing/jobs/{run['jobId']}").json()
            assert result["status"] == "failed", result
            assert result["error"]["code"] == "model_implementation_changed"
    finally:
        model_runs.compute_implementation_checksum.cache_clear()


def drawing_input(
    geometry: dict[str, Any],
    *,
    excluded: int = 1,
    note: str = "omit",
) -> tuple[dict[str, Any], dict[str, bytes]]:
    """Capture a drawing and select the requested geometry by its note.

    Args:
        geometry: WGS84 polygon that should be used in the calculation.
        excluded: Number of additional features excluded by the filter.
        note: Text retained on each excluded feature.

    Returns:
        The selection and the original features to attach when submitting it.
    """
    collection = {
        "type": "FeatureCollection",
        "name": "Study sites",
        "features": [
            {
                "type": "Feature",
                "id": "seed",
                "properties": {"name": "Chosen", "note": "include"},
                "geometry": geometry,
            },
        ]
        + [
            {
                "type": "Feature",
                "id": f"other-{index}",
                "properties": {"name": "Other", "note": note},
                "geometry": rectangle(0, 0, 1, 1),
            }
            for index in range(excluded)
        ],
    }
    selection, documents = drawing_attachment(collection)
    selection["filter"] = {
        "enabled": True, "match": "all",
        "rules": [{"field": "note", "operator": "eq", "value": "include"}],
    }
    return selection, documents


def drawing_attachment(collection: dict[str, Any]) -> tuple[dict[str, Any], dict[str, bytes]]:
    """Bind an editor collection to the checksum of its actual transmitted bytes.

    Args:
        collection: Original features to send in the model request.

    Returns:
        The whole-layer selection and its attachment keyed by the private input ID.
    """
    document = json.dumps(collection, ensure_ascii=False, separators=(",", ":")).encode()
    key = uuid4().hex
    selection = {
        "kind": "capturedVector",
        "reference": {"id": key, "sha256": hashlib.sha256(document).hexdigest()},
        "layerName": "features",
        "filter": {},
    }
    return selection, {key: document}


def test_invest_sdr_publishes_d8_maps_and_factor_provenance(
    model_boundary: Any, boundary: Any
) -> None:
    """Run the installed SDR recipe on a uniform slope and read the delivered maps.

    Args:
        model_boundary: Model HTTP client and production worker.
        boundary: Catalog source registration and disposable data directory.
    """
    from eolab_app.processing.native_processes import create_native_process

    vectors, _, original, _, _ = boundary
    client, worker, _ = model_boundary
    polygon = original.with_name("sdr-study.gpkg")
    write_geopackage_layer(
        polygon,
        "study",
        crs="EPSG:32610",
        geometry=rectangle(500000, 4000000, 500050, 4000010),
    )
    inputs = {
        "area": {"selection": register_selection(vectors, polygon), "fields": {}},
        "usle_p": None,
        "drainage": None,
    }
    for role, values, scale in (
        ("dem", [5, 4, 3, 2, 1], 1),
        ("erosivity", [100] * 5, 1),
        ("erodibility", [2] * 5, 0.1),
        ("usle_c", [50] * 5, 0.01),
    ):
        path = original.with_name(f"{role}.tif")
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=5,
            height=1,
            count=1,
            dtype="int16",
            crs="EPSG:32610",
            transform=rasterio.transform.from_origin(500000, 4000010, 10, 10),
        ) as dataset:
            dataset.write(numpy.array([values], dtype="int16"), 1)
            dataset.scales = (scale,)
        item = build_stac_item(original.parent, path)
        vectors.app.state.additional_raster_items[item["id"]] = item
        inputs[role] = {"collectionId": item["collection"], "itemId": item["id"]}

    request = model_request(
        client,
        "invest-sdr",
        inputs=inputs,
        parameters={"threshold_flow_accumulation": 4},
    )
    assert (
        post_model_run(client, {**request, "parameters": {"sdr_max": 1.1}}).status_code
        == 422
    )
    run = submit(client, request)
    worker.native = create_native_process(worker.limits)
    try:
        assert client.portal.call(worker.run_once)
    finally:
        client.portal.call(worker.native.close)
    base = f"/api/processing/jobs/{run['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    assert ready["result"]["validPixels"] == 5
    maps = {}
    totals = []
    for file in client.get(base + "/artifacts").json()["files"]:
        if file["role"] != "result":
            continue
        name = file["name"]
        response = client.get(file["url"])
        assert response.status_code == 200
        if name == "watersheds":
            totals = list(csv.DictReader(response.text.splitlines()))
            continue
        with rasterio.MemoryFile(response.content) as memory, memory.open() as output:
            assert output.crs.to_epsg() == 32610
            assert output.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
            assert output.units == (("1" if name in {"sdr", "stream"} else "t/ha/yr"),)
            maps[name] = output.read(1)[0]
    numpy.testing.assert_array_equal(maps["stream"], [0, 0, 0, 1, 1])
    # Constant C = 0.5 and slope = 0.1 give 0.5 m of upslope connectivity
    # at the head. InVEST D8 adds 1 / (C * slope) for each departing cell.
    head_ic = numpy.log10(0.5 / (3 * 20))
    assert maps["sdr"][0] == pytest.approx(0.8 / (1 + numpy.exp((0.5 - head_ic) / 2)))
    numpy.testing.assert_allclose(maps["usle"], maps["rkls"] * 0.5)
    numpy.testing.assert_allclose(maps["sed_export"], maps["usle"] * maps["sdr"])
    deposition = maps["sed_deposition"]
    assert deposition[0] == deposition[-1] == 0
    assert numpy.all(deposition[1:4] > 0)
    assert deposition.sum() + maps["sed_export"].sum() == pytest.approx(
        maps["usle"].sum()
    )
    numpy.testing.assert_allclose(maps["avoided_erosion"], maps["rkls"] - maps["usle"])
    numpy.testing.assert_allclose(
        maps["avoided_export"], maps["avoided_erosion"] * maps["sdr"] + deposition
    )
    execution = parse_yaml(client.get(base + "/run-yaml").content, run=True)[
        "execution"
    ]
    assert len(totals) == 1
    assert float(totals[0]["connected_ha"]) == pytest.approx(0.05)
    for name in ("usle", "sed_export", "sed_deposition", "avoided_export"):
        assert float(totals[0][name + "_t_yr"]) == pytest.approx(maps[name].sum() / 100)
    assert execution["numericalPolicy"]["routing"] == "D8"
    assert set(execution["sources"]) == {"dem"}
    assert set(execution["additionalSources"]) == {"erosivity", "erodibility", "usle_c"}


def test_monthly_aet_publishes_four_maps_and_records_all_input_bands(
    model_boundary: Any, boundary: Any
) -> None:
    """Submit a monthly raster, download the four maps and verify the run record.

    Args:
        model_boundary: Model HTTP client, native worker and artifact access.
        boundary: Original catalog sources and a disposable polygon workspace.
    """
    from eolab_app.processing.native_processes import create_native_process
    from test_monthly_aet import write_monthly_forcing

    vectors, _, original, _, _ = boundary
    client, worker, _ = model_boundary
    forcing = original.with_name("aet-inputs-2024-02.tif")
    write_monthly_forcing(forcing)
    item = build_stac_item(original.parent, forcing)
    vectors.app.state.additional_raster_items[item["id"]] = item
    polygon = original.with_name("aet-study.gpkg")
    write_geopackage_layer(
        polygon, "study", crs="EPSG:4326", geometry=rectangle(0, 1, 2, 2)
    )
    request = model_request(
        client,
        "monthly-aet",
        inputs={
            "raster": {"collectionId": item["collection"], "itemId": item["id"]},
            "area": {"selection": register_selection(vectors, polygon), "fields": {}},
        },
    )
    assert (
        post_model_run(
            client, {**request, "parameters": {"ndvi_change": 2}}
        ).status_code
        == 422
    )
    run = submit(client, request)
    worker.native = create_native_process(worker.limits)
    try:
        assert client.portal.call(worker.run_once)
    finally:
        client.portal.call(worker.native.close)
    base = f"/api/processing/jobs/{run['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    assert ready["result"]["validPixels"] == 2
    files = {
        file["name"]: file for file in client.get(base + "/artifacts").json()["files"]
    }
    expected = {
        "aet": 102.33690124,
        "transpiration": 0,
        "soil_evaporation": 49.94217933,
        "interception": 52.39472191,
    }
    for name, mm in expected.items():
        response = client.get(files[name]["url"])
        assert response.status_code == 200
        with rasterio.MemoryFile(response.content) as memory, memory.open() as output:
            numpy.testing.assert_allclose(
                output.read(1, masked=True).compressed(), [mm, 0], atol=1e-7
            )
            assert output.units == ("mm",)
            assert output.tags()["AET_MONTH"] == "2024-02"
    execution = parse_yaml(client.get(base + "/run-yaml").content, run=True)[
        "execution"
    ]
    assert execution["sources"]["raster"]["band"] == "all"
    assert execution["numericalPolicy"]["days"] == 29
    assert client.get(files["provenance"]["url"]).json()["validPixels"] == 2


@pytest.mark.parametrize("use_forest_polygon", [False, True])
def test_forest_scenario_uses_fixed_catalog_rasters(
    boundary: Any,
    model_boundary: Any,
    use_forest_polygon: bool,
) -> None:
    """Run through HTTP with only the study polygons, event rain and optional forest area.

    Args:
        boundary: Real catalog selection endpoint and mounted source reader.
        model_boundary: Session-scoped Processing client, worker and published outputs.
        use_forest_polygon: Restrict conversion to half the cell through the normal drawing input.
    """
    from app_support import mounted_geotiff_item
    from eolab_app.processing.native_processes import create_native_process
    from rasterio.transform import from_origin

    vectors, _, original, _, _ = boundary
    client, worker, _ = model_boundary
    models = client.get("/api/processing/models").json()["models"]
    recipe = next(model for model in models if model["id"] == "storm-runoff")
    assert recipe["version"] == "2.0.0"
    assert set(recipe["inputs"]) == {"area", "forest_area"}
    for name, code in (("cover", 130), ("soil", 2)):
        ref = recipe["steps"][0]["inputs"]["landscape"]["value"][name]
        path = original.with_name(f"{name}.tif")
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=1,
            height=1,
            count=1,
            dtype="uint8",
            crs="EPSG:4326",
            transform=from_origin(0, 0.01, 0.01, 0.01),
            nodata=255,
        ) as writer:
            writer.write(numpy.array([[code]], dtype="uint8"), 1)
        vectors.app.state.additional_raster_items[ref["itemId"]] = {
            **mounted_geotiff_item(path.as_uri()),
            "id": ref["itemId"],
        }
    site = original.with_name("study.gpkg")
    write_geopackage_layer(
        site, "study", crs="EPSG:4326", geometry=rectangle(0, 0, 0.01, 0.01)
    )
    inputs = {
        "area": {"selection": register_selection(vectors, site), "fields": {}},
        "forest_area": None,
    }
    documents = {}
    if use_forest_polygon:
        target, documents = drawing_input(rectangle(0, 0, 0.005, 0.01))
        inputs["forest_area"] = {"selection": target, "fields": {}}
    body = model_request(
        client,
        "storm-runoff",
        inputs=inputs,
        parameters={"rainfall_mm": 50},
    )
    run = submit(client, body, documents)
    url = f"/api/processing/jobs/{run['jobId']}"
    worker.native = create_native_process(worker.limits)
    try:
        assert client.portal.call(worker.run_once)
    finally:
        client.portal.call(worker.native.close)
    ready = client.get(url).json()
    assert ready["status"] == "ready", ready
    rows = ready["result"]["rows"]

    def depth(cn: int) -> float:
        """Calculate the independent reference depth for this 50 mm event.

        Args:
            cn: Published soil-B curve number for grassland or closed deciduous forest.

        Returns:
            Direct runoff depth in millimetres.
        """
        retention = 25400 / cn - 254
        return (50 - 0.2 * retention) ** 2 / (50 + 0.8 * retention)

    before, after = depth(71), depth(59)
    difference = (after - before) * (0.5 if use_forest_polygon else 1.0)
    assert len(rows) == 5
    assessed_ha = float(rows[3]["value"])
    assert [
        float(row["value"]) / (10 * assessed_ha) for row in rows[:3]
    ] == pytest.approx([before, before + difference, difference], rel=1e-5)
    files = {
        entry["name"]: entry for entry in client.get(url + "/artifacts").json()["files"]
    }
    for key, expected in (
        ("baseline", before),
        ("forest", before + difference),
        ("change", difference),
    ):
        response = client.get(files[key]["url"])
        assert response.status_code == 200
        with rasterio.MemoryFile(response.content) as memory, memory.open() as result:
            assert result.read(1).item() == pytest.approx(expected, rel=1e-5)
    assert "local" in ready["result"]["rows"][0]["expression"]


def test_outlet_run_publishes_catchment_and_locations(
    model_boundary: Any, boundary: Any
) -> None:
    """Submit one map point, real catalog sources and a drawing through the supervised worker.

    Args:
        model_boundary: Processing HTTP client, PostgreSQL-backed worker and artifact service.
        boundary: Fixture catalog for mapped soils, vegetation, drainage and the original point.
    """
    from app_support import mounted_geotiff_item
    from eolab_app.processing.native_processes import create_native_process
    from rasterio.transform import from_origin
    import fiona
    from eolab_app.catalog.geopackage import build_stac_items

    vectors, _, original, _, _ = boundary
    client, worker, _ = model_boundary
    recipe = next(
        m
        for m in client.get("/api/processing/models").json()["models"]
        if m["id"] == "outlet-storm-runoff"
    )
    assert {k: v["geometry"] for k, v in recipe["inputs"].items()} == {
        "area": "polygon",
        "forest_area": "polygon",
        "outlet": "point",
    }
    for role, values, dtype in (
        ("cover", [130, 130, 130], "uint8"),
        ("soil", [2, 2, 2], "uint8"),
        ("direction", [1, 0, 0], "uint8"),
        ("accumulation", [1, 2, 1], "uint32"),
    ):
        family = "landscape" if role in {"cover", "soil"} else "routing"
        ref = recipe["steps"][0]["inputs"][family]["value"][role]
        path = original.with_name(f"outlet-{role}.tif")
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=3,
            height=1,
            count=1,
            dtype=dtype,
            crs="EPSG:4326",
            transform=from_origin(0, 0.01, 0.01, 0.01),
            nodata=int(numpy.iinfo(dtype).max),
        ) as dest:
            dest.write(numpy.array([values], dtype=dtype), 1)
        vectors.app.state.additional_raster_items[ref["itemId"]] = {
            **mounted_geotiff_item(path.as_uri()),
            "id": ref["itemId"],
        }
    gauge = original.with_name("outlet.gpkg")
    write_geopackage_layer(
        gauge,
        "outlet",
        crs="EPSG:4326",
        geometry_type="Point",
        geometry={"type": "Point", "coordinates": [0.021, 0.005]},
    )
    (item,) = build_stac_items(gauge.parent, gauge)
    vectors.app.state.vector_items[item["id"]] = item
    selection = {
        "collectionId": item["collection"],
        "itemId": item["id"],
        "assetKey": "data",
        "layerName": "outlet",
        "filter": {"enabled": True, "match": "all", "rules": []},
    }
    study, documents = drawing_input(rectangle(0.005, 0, 0.03, 0.01))
    body = model_request(
        client,
        "outlet-storm-runoff",
        inputs={
            "area": {"selection": study, "fields": {}},
            "forest_area": None,
            "outlet": {"selection": selection, "fields": {}},
        },
        parameters={"rainfall_mm": 50, "radius_km": 1},
    )
    job_id = submit(client, body, documents)["jobId"]
    url = f"/api/processing/jobs/{job_id}"
    worker.native = create_native_process(worker.limits)
    try:
        assert client.portal.call(worker.run_once)
    finally:
        client.portal.call(worker.native.close)
    ready = client.get(url).json()
    assert ready["status"] == "ready", ready
    rows = ready["result"]["rows"]
    assert float(rows[2]["value"]) < 0
    assert float(rows[4]["value"]) == pytest.approx(
        0.75 * float(rows[3]["value"]), rel=1e-6
    )
    files = {
        entry["name"]: entry for entry in client.get(url + "/artifacts").json()["files"]
    }
    with (
        rasterio.MemoryFile(client.get(files["catchment"]["url"]).content) as mem,
        mem.open() as grid,
    ):
        numpy.testing.assert_array_equal(grid.read(1), [[1, 1]])
    points = original.with_name("returned-outlet-locations.gpkg")
    points.write_bytes(client.get(files["locations"]["url"]).content)
    with fiona.open(points, layer="outlets") as features:
        assert [tuple(f.geometry.coordinates) for f in features] == pytest.approx(
            [(0.021, 0.005), (0.015, 0.005)]
        )
    provenance = client.get(files["provenance"]["url"]).json()
    assert provenance["upstreamCells"] == 2
    assert provenance["outlet"]["distance_m"] > 600
    from eolab_app.catalog.folder_access import FolderRule, RULES_KEY

    service = model_boundary[2]
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    protected_lease = client.portal.call(
        service.download_model_artifact, owner, job_id, files["locations"]["artifactId"]
    )
    public_lease = client.portal.call(
        service.download_model_artifact, owner, job_id, files["catchment"]["artifactId"]
    )
    child_request = {
        **body,
        "requestId": uuid4().hex,
        "inputs": {
            **body["inputs"],
            "outlet": {
                "selection": {
                    "kind": "runArtifact",
                    "jobId": job_id,
                    "artifactId": files["locations"]["artifactId"],
                    "layerName": "outlets",
                    "filter": {"featureIds": ["1"]},
                },
                "fields": {},
            },
        },
    }
    child = submit(client, child_request, documents)
    item["properties"][RULES_KEY] = [
        FolderRule(
            view="public", analyze="public", downloads="key_required"
        ).model_dump(mode="json")
    ]
    assert client.get(url).json()["result"]["rows"] == rows
    assert client.get(files["catchment"]["url"]).status_code == 200
    for result_url in (
        files["locations"]["url"],
        files["provenance"]["url"],
        url + "/provenance",
    ):
        assert client.get(result_url).status_code == 200, result_url
    assert client.portal.call(service.transfer_heartbeat, protected_lease.lease_id)
    assert client.portal.call(service.transfer_heartbeat, public_lease.lease_id)
    assert client.portal.call(service.transfer_heartbeat, public_lease.lease_id, True)
    assert client.get(f"/api/processing/jobs/{child['jobId']}").status_code == 200
    with psycopg.connect(service.jobs.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET catalog_input_version=1 " "WHERE id=ANY(%s)",
            ([job_id, child["jobId"]],),
        )
    assert client.get(url).json()["result"]["rows"] == rows
    assert client.get(files["locations"]["url"]).status_code == 200
    assert client.get(f"/api/processing/jobs/{child['jobId']}").status_code == 200
    item["properties"][RULES_KEY][0]["analyze"] = "disabled"
    assert not client.portal.call(service.transfer_heartbeat, protected_lease.lease_id)
    assert client.get(files["locations"]["url"]).status_code == 403
    assert client.get(f"/api/processing/jobs/{child['jobId']}").status_code == 403


@pytest.mark.parametrize("source_origin", ["catalog", "drawing", "collaborative"])
def test_polygon_flow_area_publishes_the_selected_direction_as_a_geotiff(
    model_boundary: Any, boundary: Any, source_origin: str
) -> None:
    """Run the production native worker and download its expected flow mask.

    Args:
        model_boundary: Real model HTTP routes, worker and publication service.
        boundary: Catalog raster with elevations increasing east and south, plus
            the vector selection API.
        source_origin: Supply the seed from the catalog, a drawing, or a filtered layer with several contributors.
    """
    from eolab_app.processing.native_processes import create_native_process

    vector_client, _, dem_path, _, _ = boundary
    client, worker, service = model_boundary
    with rasterio.open(dem_path) as dem:
        x, y = dem.xy(50, 40)
        radius = abs(dem.transform.a) / 4
        crs = dem.crs.to_string()
    path = dem_path.with_name("flow-site.gpkg")
    write_geopackage_layer(
        path,
        "site",
        crs=crs,
        geometry=rectangle(x - radius, y - radius, x + radius, y + radius),
    )
    selection = register_selection(vector_client, path)
    documents = {}
    if source_origin != "catalog":
        geometry = rasterio.warp.transform_geom(
            crs, "EPSG:4326", rectangle(x - radius, y - radius, x + radius, y + radius)
        )
        selection, documents = (
            drawing_input(geometry, excluded=500, note="é" * 9000)
            if source_origin == "collaborative"
            else drawing_input(geometry)
        )
    body = model_request(
        client,
        "polygon-flow-area",
        inputs={"dem": SOURCE, "polygon": {"selection": selection, "fields": {}}},
        parameters={"upstream": True, "downstream": False},
    )
    empty = client.post(
        "/api/processing/model-runs",
        json={**body, "parameters": {"upstream": False, "downstream": False}},
        headers=HEADERS,
    )
    assert empty.status_code == 422
    assert empty.json()["detail"] == {
        "code": "invalid_flow_direction",
        "message": "Choose at least one flow direction.",
    }
    invalid = client.post(
        "/api/processing/model-runs",
        json={**body, "parameters": {"upstream": "false", "downstream": True}},
        headers=HEADERS,
    )
    assert invalid.status_code == 422
    assert invalid.json()["detail"]["code"] == "invalid_model_inputs"
    run = submit(client, body, documents)
    worker.native = create_native_process(worker.limits)
    try:
        assert client.portal.call(worker.run_once)
    finally:
        client.portal.call(worker.native.close)
    identifier = run["jobId"]
    base = f"/api/processing/jobs/{identifier}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    assert ready["result"]["label"] == "Raster mask"
    assert ready["result"]["validPixels"] == 10_000
    output = client.get(base + "/artifacts").json()["files"][0]
    assert (output["name"], output["mediaType"], output["role"]) == (
        "mask",
        "image/tiff",
        "result",
    )
    download = client.get(output["url"])
    assert download.status_code == 200
    with rasterio.MemoryFile(download.content) as memory, memory.open() as mask:
        expected = numpy.zeros((100, 100), dtype="uint8")
        # The ramp's lowest neighbour lies northwest. The seed receives flow
        # along the southeast diagonal, starting one cell outside the polygon.
        steps = numpy.arange(1, 50)
        expected[50 + steps, 40 + steps] = 1
        numpy.testing.assert_array_equal(mask.read(1), expected)
        assert mask.nodata == 255
    run_yaml = parse_yaml(client.get(base + "/run-yaml").content, run=True)
    assert run_yaml["execution"]["numericalPolicy"]["engine"] == "pyflwdir"
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    rendered_source = client.portal.call(
        service.resolve_model_artifact, owner, identifier, output["artifactId"]
    )
    assert rendered_source.path.read_bytes() == download.content
    client.cookies.clear()
    assert client.get(output["url"]).status_code == 404


@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_model_renaming_preserves_execution_and_changes_only_display_names(
    model_boundary: Any,
    store: PostgresJobStore,
    monkeypatch: pytest.MonkeyPatch,
    model_id: str,
) -> None:
    """Names survive preparation and update every download without changing result bytes.

    Args:
        model_boundary: Real model HTTP, native worker and artifact storage.
        store: Disposable PostgreSQL lifecycle owner.
        monkeypatch: Rename after worker preparation but before its stale snapshot is saved.
        model_id: Table or raster model using the common naming contract.
    """
    client, worker, _ = model_boundary
    body = model_request(client, model_id, utcOffsetMinutes=-420)
    submitted = submit(client, body)
    base = f"/api/processing/jobs/{submitted['jobId']}"
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    timestamp = (
        datetime.fromisoformat(submitted["createdAt"])
        .astimezone(timezone(timedelta(minutes=-420)))
        .strftime("%Y_%m_%d_%H_%M_%S")
    )
    assert submitted["name"] == body["label"]
    assert submitted["nameTimestamp"] == timestamp
    assert submitted["label"] == f"{body['label']} · {timestamp}"
    queued = client.patch(
        base + "/name", json={"label": "Queued name"}, headers=HEADERS
    )
    assert queued.status_code == 200, queued.text
    save_prepared = store.save_prepared_job

    def rename_before_saving(
        identifier: str, attempt: str, prepared: PreparedJobPlan
    ) -> dict[str, Any]:
        """Edit a name after its original preparation snapshot has already been captured.

        Args:
            identifier: Claimed calculation identity.
            attempt: Current worker token.
            prepared: Existing calculation plan containing the worker's earlier summary.

        Returns:
            Saved calculation plan with subscriber display settings kept independently.
        """
        renamed = client.patch(
            base + "/name", json={"label": "During preparation"}, headers=HEADERS
        )
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["status"] == "running"
        return save_prepared(identifier, attempt, prepared)

    monkeypatch.setattr(store, "save_prepared_job", rename_before_saving)
    assert client.portal.call(worker.run_once)
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    assert ready["name"] == "During preparation"
    before = store.get(submitted["jobId"], owner)
    original_files = {
        file["artifactId"]: client.get(file["url"]).content
        for file in ready["artifacts"]["files"]
    }
    original_result = client.get(base + "/result").content
    original_provenance = client.get(base + "/provenance").content
    renamed_response = client.patch(
        base + "/name", json={"label": "Café biomass / 2021"}, headers=HEADERS
    )
    assert renamed_response.status_code == 200, renamed_response.text
    renamed = renamed_response.json()
    assert renamed["name"] == "Café biomass / 2021"
    assert renamed["createdAt"] == submitted["createdAt"]
    assert renamed["nameTimestamp"] == timestamp
    assert renamed["updatedAt"] > ready["updatedAt"]
    assert submit(client, body)["name"] == renamed["name"]
    assert (
        client.get("/api/processing/model-runs").json()["jobs"][0]["name"]
        == renamed["name"]
    )
    for file in renamed["artifacts"]["files"]:
        assert file["displayName"] == f"{file['label']} · {renamed['label']}"
        assert f"_cafe-biomass-2021_{timestamp}." in file["filename"]
        download = client.get(file["url"])
        assert download.content == original_files[file["artifactId"]]
        assert (
            f'filename="{file["filename"]}"' in download.headers["content-disposition"]
        )
        assert (
            client.head(file["url"]).headers["content-disposition"]
            == download.headers["content-disposition"]
        )
        assert (
            client.get(file["url"], headers={"Range": "bytes=0-3"}).content
            == download.content[:4]
        )
    for suffix, original in (
        ("/result", original_result),
        ("/provenance", original_provenance),
    ):
        download = client.get(base + suffix)
        assert download.content == original
        assert (
            f"_cafe-biomass-2021_{timestamp}."
            in download.headers["content-disposition"]
        )
    for suffix in ("model-yaml", "run-yaml"):
        download = client.get(f"{base}/{suffix}")
        assert (
            f'filename="{suffix}_cafe-biomass-2021_{timestamp}.yaml"'
            in download.headers["content-disposition"]
        )
    assert client.get(base + "/invocation").json()["label"] == renamed["name"]
    assert (
        parse_yaml(client.get(base + "/run-yaml").content, run=True)["invocation"][
            "label"
        ]
        == renamed["name"]
    )
    after = store.get(submitted["jobId"], owner)
    for field in (
        "request_hash",
        "summary",
        "artifact",
        "retained_metadata",
        "retained_outcome",
        "created_at",
        "expires_at",
    ):
        assert after[field] == before[field]
    assert after["retained_metadata"]["invocation"]["label"] == body["label"]


def test_download_lease_keeps_readable_filename_after_result_expiry(
    model_boundary: Any, store: PostgresJobStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An acquired transfer can finish naming and reading its file after the run expires.

    Args:
        model_boundary: Real model API, worker and result storage.
        store: Disposable lifecycle store that grants the original download lease.
        monkeypatch: Pause the service's acquire boundary at an already granted lease.
    """
    client, worker, service = model_boundary
    job = submit(client, model_request(client))
    assert client.portal.call(worker.run_once)
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    row, lease = store.acquire_transfer(job["jobId"], owner)
    with psycopg.connect(store.conninfo) as connection:
        row["expires_at"] = connection.execute(
            "UPDATE processing.jobs SET expires_at=now()-interval '1 second' WHERE id=%s RETURNING expires_at",
            (row["job_id"],),
        ).fetchone()[0]

    def acquired_before_expiry(
        identifier: str,
        requesting_owner: str,
        catalog_subject: dict[str, str],
    ) -> tuple[dict[str, Any], str]:
        """Return the lease already granted before result expiry.

        Args:
            identifier: Expected public model-run identity.
            requesting_owner: Original session hash.
            catalog_subject: Session references to retain with this public download.

        Returns:
            The owned result snapshot and active transfer lease.
        """
        assert identifier == job["jobId"] and requesting_owner == owner
        assert catalog_subject == {}
        return row, lease

    monkeypatch.setattr(store, "acquire_transfer", acquired_before_expiry)
    try:
        download = client.portal.call(service.download, owner, job["jobId"])
        assert (
            download.filename == f"statistics_my-model-run_{job['nameTimestamp']}.csv"
        )
        assert download.path.is_file()
        assert download.lease_id == lease
    finally:
        store.transfer_heartbeat(lease, True)


def test_model_rename_rejects_invalid_names(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Leave the queued run untouched after each invalid rename request.

    Args:
        model_boundary: Real model HTTP and worker composition.
        store: PostgreSQL store used to verify the original queued run.
    """
    client, _, _ = model_boundary
    identifier = submit(client, model_request(client))["jobId"]
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    for body in (
        {"label": " "},
        {"label": "x" * 81},
        {"label": "Renamed", "utcOffsetMinutes": 60},
    ):
        response = client.patch(
            f"/api/processing/jobs/{identifier}/name", json=body, headers=HEADERS
        )
        assert response.status_code == 422, (body, response.text)
        job = store.get(identifier, owner)
        assert job["status"] == "queued", body
        assert job["presentation"] == {"utcOffsetMinutes": 0}, body


@pytest.mark.parametrize("rejection", ["owner", "origin", "deleted", "operation"])
def test_model_rename_checks_owner_origin_and_availability(
    model_boundary: Any, store: PostgresJobStore, rejection: str
) -> None:
    """Renaming uses the existing same-origin session and model-run ownership boundary.

    Args:
        model_boundary: Real model HTTP and worker composition.
        store: Disposable store for an unrelated operation fixture.
        rejection: Unauthorized, deleted or unrelated job case.
    """
    client, _, _ = model_boundary
    job = submit(client, model_request(client))
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    identifier = job["jobId"]
    body = {"label": "Renamed"}
    headers = HEADERS
    if rejection == "owner":
        client.cookies.clear()
        expected = 404
    elif rejection == "origin":
        headers = {**HEADERS, "Origin": "https://another.example"}
        expected = 403
    elif rejection == "deleted":
        store.cancel(identifier, owner)
        store.cancel(identifier, owner, delete=True)
        expected = 409
    else:
        other = store.submit(
            owner,
            uuid4().hex,
            PreparedJobPlan({}, {}, operation="test.unrelated.v1"),
            "unrelated",
        )
        identifier = other["id"]
        expected = 409
    response = client.patch(
        f"/api/processing/jobs/{identifier}/name", json=body, headers=headers
    )
    assert response.status_code == expected, response.text
    assert store.get(job["jobId"], owner)["presentation"] == {"utcOffsetMinutes": 0}


@pytest.mark.parametrize("state", ["cancelled", "failed", "interrupted"])
def test_terminal_model_runs_can_be_renamed(
    model_boundary: Any, store: PostgresJobStore, state: str
) -> None:
    """Editing a stopped run names its history without resuming the calculation.

    Args:
        model_boundary: Real model HTTP and worker composition.
        store: Disposable lifecycle store.
        state: Unsuccessful terminal state to preserve through renaming.
    """
    client, worker, _ = model_boundary
    job = submit(client, model_request(client))
    base = f"/api/processing/jobs/{job['jobId']}"
    if state == "cancelled":
        client.post(base + "/cancel", headers=HEADERS)
    elif state == "interrupted":
        store.interrupt_unfinished_jobs_on_restart()
    else:
        claimed = store.claim_next_job()
        assert store.finish(
            claimed["id"],
            claimed["attempt_id"],
            None,
            {"code": "test", "detail": "Test failure"},
        )
    response = client.patch(
        base + "/name", json={"label": "Stopped test"}, headers=HEADERS
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == state
    assert response.json()["name"] == "Stopped test"
    assert not client.portal.call(worker.run_once)


def test_model_executes_real_summary_and_exports_without_installed_definition(
    model_boundary: Any, store: Any
) -> None:
    """Produce the same scalar values as the existing aggregate and retain YAML.

    Args:
        model_boundary: Composed Models API and native worker.
        store: Real job store used for lifecycle assertions.
    """
    client, worker, service = model_boundary
    body = model_request(client)
    job = submit(client, body)
    identifier = job["jobId"]
    assert job["operation"] == "model.run.v1" and job["metadataExpiresAt"] is None
    recipe = client.get(f"/api/processing/jobs/{identifier}/model-yaml")
    assert recipe.status_code == 200
    definition = ModelDefinition.model_validate(parse_yaml(recipe.content))
    assert definition.digest == body["model"]["definitionSha256"]
    pending = client.get(f"/api/processing/jobs/{identifier}/run-yaml")
    captured = parse_yaml(pending.content, run=True)
    invocation_response = client.get(f"/api/processing/jobs/{identifier}/invocation")
    assert invocation_response.status_code == 200
    assert invocation_response.json() == {
        **captured["invocation"],
        "datasets": [[SOURCE["collectionId"], SOURCE["itemId"]]],
    }
    assert "no-store" in invocation_response.headers["cache-control"]
    assert "source_path" not in invocation_response.text
    assert captured["invocation"]["parameters"] == {"summary": "sum(a)"}
    assert captured["execution"]["state"] == "pending"
    assert "grid" not in captured["execution"]
    assert "source_path" not in pending.text and "://" not in pending.text
    service.model_registry = ModelRegistry(())
    assert submit(client, body)["jobId"] == identifier
    assert (
        client.get(
            "/api/processing/models/raster-summary/versions/1.1.0/yaml"
        ).status_code
        == 404
    )
    assert (
        client.get(f"/api/processing/jobs/{identifier}/model-yaml").content
        == recipe.content
    )
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{identifier}").json()
    assert ready["status"] == "ready", ready
    assert ready["metadataExpiresAt"] is not None
    result = client.get(ready["result"]["url"])
    assert result.status_code == 200 and "My model run" in result.text
    assert client.get(ready["result"]["provenanceUrl"]).status_code == 200
    assert hashlib.sha256(result.content).hexdigest() == ready["result"]["sha256"]
    exported = parse_yaml(
        client.get(f"/api/processing/jobs/{identifier}/run-yaml").content, run=True
    )
    RunDocument.model_validate(exported)
    assert exported["invocation"] == captured["invocation"]
    assert exported["execution"]["state"] == "prepared"
    assert exported["execution"]["sources"] == captured["execution"]["sources"]
    assert exported["execution"]["outcome"]["status"] == "ready"
    assert exported["execution"]["outcome"]["statistics"] == ready["result"]["rows"]
    aggregate = client.post(
        "/api/processing/raster-calculations",
        headers=HEADERS,
        json={
            "requestId": uuid4().hex,
            "sources": {"a": SOURCE},
            "selectedBounds": AREA,
            "calculations": [{"label": "My model run", "expression": "sum(a)"}],
        },
    )
    assert aggregate.status_code == 202, aggregate.text
    assert client.portal.call(worker.run_once)
    legacy = client.get(f"/api/processing/jobs/{aggregate.json()['jobId']}").json()
    assert legacy["result"]["rows"] == ready["result"]["rows"]
    assert exported["execution"]["grid"] == legacy["grid"]
    assert [
        item["operation"] for item in client.get("/api/processing/jobs").json()["jobs"]
    ] == ["raster.aggregate.v1"]
    mixed = client.post(
        "/api/processing/jobs/status",
        headers=HEADERS,
        json={"jobIds": [identifier, legacy["jobId"]]},
    )
    assert mixed.status_code == 200, mixed.text
    assert [item["operation"] for item in mixed.json()["jobs"]] == [
        "model.run.v1",
        "raster.aggregate.v1",
    ]


@pytest.mark.parametrize(
    "model_id,unrelated_count", [("raster-summary", 55), ("raster-clip", 1)]
)
def test_model_owner_idempotency_pagination_and_cancel(
    model_boundary: Any, store: Any, model_id: str, unrelated_count: int
) -> None:
    """Keep both model histories private and paginate past unrelated operations.

    Args:
        model_id: Summary or clip recipe under the same lifecycle contract.
        unrelated_count: Later jobs to exclude, exceeding a full page for summary.
        model_boundary: HTTP and native worker fixture.
        store: Real storage for opaque unrelated-job fixtures.
    """
    client, worker, _ = model_boundary
    first_body = model_request(client, model_id)
    first = submit(client, first_body)
    assert submit(client, first_body)["jobId"] == first["jobId"]
    conflict = client.post(
        "/api/processing/model-runs",
        headers=HEADERS,
        json={**first_body, "label": "Changed"},
    )
    assert conflict.status_code == 409
    second = submit(client, model_request(client, model_id, label="Second"))
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    for index in range(unrelated_count):
        unrelated = store.submit(
            owner,
            uuid4().hex,
            PreparedJobPlan({}, {}, operation="test.unrelated.v1"),
            str(index),
        )
        store.cancel(unrelated["id"], owner)
    page = client.get("/api/processing/model-runs?limit=1").json()
    assert [job["jobId"] for job in page["jobs"]] == [second["jobId"]]
    last = client.get(
        "/api/processing/model-runs", params={"limit": 1, "cursor": page["nextCursor"]}
    ).json()
    assert [job["jobId"] for job in last["jobs"]] == [first["jobId"]]
    assert last["nextCursor"] is None
    assert client.get("/api/processing/model-runs?cursor=bad!").status_code == 422
    assert client.get("/api/processing/model-runs?limit=101").status_code == 422
    with TestClient(client.app, base_url="https://testserver") as stranger:
        assert (
            stranger.get(f"/api/processing/jobs/{first['jobId']}/run-yaml").status_code
            == 404
        )
        assert (
            stranger.get(
                f"/api/processing/jobs/{first['jobId']}/invocation"
            ).status_code
            == 404
        )
        assert stranger.get("/api/processing/model-runs").json()["jobs"] == []
        assert (
            stranger.get(
                "/api/processing/model-runs", params={"cursor": page["nextCursor"]}
            ).json()["jobs"]
            == []
        )
    cancelled = client.post(
        f"/api/processing/jobs/{first['jobId']}/cancel", headers=HEADERS
    )
    assert cancelled.status_code == 202 and cancelled.json()["status"] == "cancelled"
    assert (
        client.get(f"/api/processing/jobs/{first['jobId']}/run-yaml").status_code == 200
    )
    assert client.portal.call(worker.run_once)
    assert (
        client.get(f"/api/processing/jobs/{second['jobId']}").json()["status"]
        == "ready"
    )


def test_model_history_retains_files_after_an_operation_is_retired(
    model_boundary: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep an owner's mixed Runs page and current cancellation available after retirement.

    Args:
        model_boundary: Real model HTTP, PostgreSQL and native raster worker.
        monkeypatch: Remove the clip implementation after publication.
    """
    from eolab_app.processing import model_operations

    client, worker, _ = model_boundary
    clip = submit(client, model_request(client, "raster-clip"))
    assert client.portal.call(worker.run_once)
    clip_url = f"/api/processing/jobs/{clip['jobId']}"
    published = client.get(clip_url).json()
    assert published["result"] is not None
    files = published["artifacts"]["files"]
    current = submit(client, model_request(client, "raster-summary"))
    installed = dict(model_operations.OPERATIONS)
    del installed["raster.clip.v1"]
    monkeypatch.setattr(model_operations, "OPERATIONS", installed)

    response = client.get("/api/processing/model-runs")
    assert response.status_code == 200, response.text
    newest, retired = response.json()["jobs"]
    assert newest["jobId"] == current["jobId"] and newest["status"] == "queued"
    assert retired["jobId"] == clip["jobId"] and retired["status"] == "ready"
    assert retired["result"] is None
    assert retired["artifacts"]["files"] == files
    assert client.get(files[0]["url"]).status_code == 200
    assert client.get(clip_url).json()["artifacts"] == published["artifacts"]
    cancelled = client.post(
        f"/api/processing/jobs/{current['jobId']}/cancel", headers=HEADERS
    )
    assert cancelled.status_code == 202 and cancelled.json()["status"] == "cancelled"


def test_model_history_pages_through_more_than_fifty_runs(model_boundary: Any) -> None:
    """Retrieve every retained model run when the session has more than 50.

    Args:
        model_boundary: Model HTTP service and its real PostgreSQL store.
    """
    client, _, _ = model_boundary
    template = model_request(client)
    submitted = []
    for index in range(55):
        job = submit(
            client,
            {**template, "requestId": uuid4().hex, "label": f"Run {index}"},
        )
        submitted.append(job["jobId"])
        # Keep the queue allowance available without deleting history.
        response = client.post(
            f"/api/processing/jobs/{job['jobId']}/cancel", headers=HEADERS
        )
        assert response.status_code == 202, response.text

    collected = []
    cursor = None
    for expected_size in (20, 20, 15):
        params = {"limit": 20}
        if cursor is not None:
            params["cursor"] = cursor
        response = client.get("/api/processing/model-runs", params=params)
        assert response.status_code == 200, response.text
        page = response.json()
        assert len(page["jobs"]) == expected_size
        collected.extend(job["jobId"] for job in page["jobs"])
        cursor = page["nextCursor"]
    assert cursor is None
    assert collected == list(reversed(submitted))


@pytest.mark.parametrize("terminal", ["ready", "interrupted", "cancelled", "failed"])
@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_model_capture_survives_cleanup_then_expires(
    model_boundary: Any, store: Any, terminal: str, model_id: str
) -> None:
    """Retention starts at the first terminal transition, independent of cleanup.

    Args:
        model_id: Summary or clip recipe under the same lifecycle contract.
        model_boundary: Model application and worker.
        store: Real PostgreSQL adapter.
        terminal: Completion or termination path under test.
    """
    client, worker, _ = model_boundary
    job = submit(client, model_request(client, model_id))
    identifier = job["jobId"]
    if terminal == "ready":
        assert client.portal.call(worker.run_once)
    elif terminal == "interrupted":
        assert store.interrupt_unfinished_jobs_on_restart() == 1
    elif terminal == "cancelled":
        client.post(f"/api/processing/jobs/{identifier}/cancel", headers=HEADERS)
    else:
        claimed = store.claim_next_job()
        assert store.finish(
            claimed["id"],
            claimed["attempt_id"],
            None,
            {"code": "fixture_failure", "detail": "Sanitized fixture failure."},
        )
    initial = client.get(f"/api/processing/jobs/{identifier}").json()
    deadline = initial["metadataExpiresAt"]
    assert initial["status"] == terminal and deadline is not None
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET expires_at=now()-interval '1 second' WHERE id=%s",
            (identifier,),
        )
    for candidate in store.cleanup_candidates():
        if candidate["attempt_id"]:
            worker.artifacts.remove(candidate["attempt_id"])
        store.cleaned(candidate["id"])
    if terminal == "interrupted":
        with psycopg.connect(store.conninfo) as connection:
            connection.execute(
                "UPDATE processing.jobs SET catalog_inputs=NULL WHERE id=%s",
                (identifier,),
            )
    exported = client.get(f"/api/processing/jobs/{identifier}/run-yaml")
    assert exported.status_code == 200, exported.text
    assert (
        client.get(f"/api/processing/jobs/{identifier}/invocation").status_code == 200
    )
    document = parse_yaml(exported.content, run=True)
    assert document["execution"]["outcome"]["status"] == terminal
    assert (
        client.get(f"/api/processing/jobs/{identifier}").json()["metadataExpiresAt"]
        == deadline
    )
    with psycopg.connect(store.conninfo) as connection:
        assert (
            connection.execute(
                "SELECT spec,retained_metadata FROM processing.jobs WHERE id=%s",
                (identifier,),
            ).fetchone()[0]
            is None
        )
        connection.execute(
            "UPDATE processing.jobs SET metadata_expires_at=now()-interval '1 second' WHERE id=%s",
            (identifier,),
        )
    assert client.get(f"/api/processing/jobs/{identifier}/run-yaml").status_code == 410
    assert (
        client.get(f"/api/processing/jobs/{identifier}/invocation").status_code == 410
    )
    store.cleanup_candidates()
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT retained_metadata,retained_outcome FROM processing.jobs WHERE id=%s",
            (identifier,),
        ).fetchone() == (None, None)


@pytest.mark.parametrize("retention_seconds", [3600, 14 * 86_400])
def test_model_metadata_keeps_the_retention_chosen_at_submission(
    model_boundary: Any, store: Any, retention_seconds: int
) -> None:
    """Keep model details for seven days or a longer configured lifetime.

    Args:
        model_boundary: Model HTTP service and its worker.
        store: Real job storage with replaceable deployment limits.
        retention_seconds: A shorter or longer lifetime than the seven-day default.
    """
    client, _, _ = model_boundary
    store.limits = replace(store.limits, metadata_ttl_seconds=retention_seconds)
    job = submit(client, model_request(client))
    identifier = job["jobId"]
    # A deployment setting changed while this job waits must not alter its promise.
    store.limits = replace(store.limits, metadata_ttl_seconds=2 * 86_400)
    with psycopg.connect(store.conninfo) as connection:
        before = connection.execute("SELECT clock_timestamp()").fetchone()[0]
    cancelled = client.post(
        f"/api/processing/jobs/{identifier}/cancel", headers=HEADERS
    )
    assert cancelled.status_code == 202, cancelled.text
    with psycopg.connect(store.conninfo) as connection:
        after = connection.execute("SELECT clock_timestamp()").fetchone()[0]
    deadline = datetime.fromisoformat(cancelled.json()["metadataExpiresAt"])
    effective_seconds = max(retention_seconds, 7 * 86_400)
    assert before + timedelta(seconds=effective_seconds) <= deadline
    assert deadline <= after + timedelta(seconds=effective_seconds)
    store.cleaned(identifier)
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET updated_at=now()-interval '8 days' WHERE id=%s",
            (identifier,),
        )
    store.cleanup_candidates()
    assert client.get(f"/api/processing/jobs/{identifier}/run-yaml").status_code == 200
    assert (
        client.get(f"/api/processing/jobs/{identifier}").json()["metadataExpiresAt"]
        == cancelled.json()["metadataExpiresAt"]
    )
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET metadata_expires_at=now()-interval '1 second' WHERE id=%s",
            (identifier,),
        )
    store.cleanup_candidates()
    assert client.get(f"/api/processing/jobs/{identifier}").status_code == 404


@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_model_delete_revokes_exports_and_retry_recovers_after_input_loss(
    model_boundary: Any, store: Any, model_id: str
) -> None:
    """Deleting a terminal run revokes its exports while preserving retry tombstones.

    Args:
        model_id: Summary or clip recipe under the same lifecycle contract.
        model_boundary: Composed HTTP and native worker.
        store: Real owned job storage.
    """
    client, worker, service = model_boundary
    body = model_request(client, model_id)
    job = submit(client, body)
    identifier = job["jobId"]
    service.model_authorizer = None
    assert submit(client, body)["jobId"] == identifier
    assert client.portal.call(worker.run_once)
    response = client.delete(f"/api/processing/jobs/{identifier}", headers=HEADERS)
    assert response.status_code == 200, response.text
    assert (
        client.get(f"/api/processing/jobs/{identifier}/model-yaml").status_code == 410
    )
    assert client.get(f"/api/processing/jobs/{identifier}/run-yaml").status_code == 410
    assert submit(client, body)["status"] == "deleted"


def test_model_origin_size_and_metadata_limits(model_boundary: Any, store: Any) -> None:
    """Keep HTTP and retained-record limits at their owning boundaries.

    Args:
        model_boundary: Real model HTTP boundary.
        store: Real generic metadata storage boundary.
    """
    client, _, _ = model_boundary
    body = model_request(client)
    assert client.post("/api/processing/model-runs", json=body).status_code == 403
    assert (
        client.post(
            "/api/processing/model-runs",
            json=body,
            headers={**HEADERS, "Origin": "https://foreign.example"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/processing/model-runs",
            content=b" " * (256 * 1024 + 1),
            headers={**HEADERS, "Content-Type": "application/json"},
        ).status_code
        == 413
    )
    with pytest.raises(ProcessingError, match="retained metadata"):
        store.submit(
            "fixture-owner",
            uuid4().hex,
            PreparedJobPlan(
                {},
                {},
                operation="test.v1",
                retained_metadata={"oversized": "x" * (192 * 1024)},
            ),
            "fixture-request",
        )


@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_model_vector_filter_preserves_catalog_selection(
    model_boundary: Any,
    boundary: Any,
    tmp_path: Path,
    model_id: str,
) -> None:
    """Clip or summarize selected original polygons and record the exact sources.

    Args:
        model_id: Summary or clip recipe under the same lifecycle contract.
        model_boundary: Model API and worker with the neutral selection reader.
        boundary: Existing vector-selection/catalog API fixture.
        tmp_path: Mounted fixture root.
    """
    client, worker, _ = model_boundary
    source_client = boundary[0]
    path = tmp_path / "selection.gpkg"
    write_geopackage_layer(
        path,
        "mask",
        crs="EPSG:4326",
        geometry=rectangle(0.1, 9.1, 0.9, 9.9),
    )
    selection = register_selection(source_client, path)
    selection["filter"] = {
        "enabled": True,
        "match": "all",
        "rules": [
            {"field": "secret", "operator": "eq", "value": "must not reach browser"},
        ],
    }
    area = {"kind": "catalogSelection", "selection": selection}
    body = model_request(
        client,
        model_id,
        inputs={
            "raster": SOURCE,
            "area": area,
        },
    )
    job = submit(client, body)
    status_url = f"/api/processing/jobs/{job['jobId']}"
    assert client.portal.call(worker.run_once)
    status = client.get(status_url).json()
    assert status["status"] == "ready", status
    capture = parse_yaml(
        client.get(f"/api/processing/jobs/{job['jobId']}/run-yaml").content, run=True
    )
    assert capture["invocation"]["inputs"]["area"] == area


@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_model_raster_uses_authorized_catalog_source(
    model_boundary: Any, model_id: str
) -> None:
    """Resolve accepted catalog references without comparing historical fingerprints.

    Args:
        model_id: Summary or clip recipe under the same lifecycle contract.
        model_boundary: HTTP/worker boundary with replaceable catalog provider.
    """
    client, worker, _ = model_boundary
    job = submit(client, model_request(client, model_id))
    original = worker.authorizer

    class ChangedCatalog:
        """Represent an authoritative catalog refresh after admission."""

        async def authorize(self, source: Any) -> AuthorizedRaster:
            """Return the same authorized source with a new catalog identity.

            Args:
                source: Current catalog request.

            Returns:
                Changed catalog signature, without altering the mounted fixture.
            """
            authorized = await original.authorize(source)
            changed = replace(
                authorized.source_signature,
                size_bytes=authorized.source_signature.size_bytes + 1,
            )
            return AuthorizedRaster(authorized.source_path, changed)

    worker.authorizer = ChangedCatalog()
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready


@pytest.mark.parametrize("area_kind", ["wholeRaster", "polygonArea"])
def test_model_whole_raster_and_owned_polygon_inputs(
    model_boundary: Any,
    area_kind: str,
) -> None:
    """Use existing area contracts and preserve accepted private polygon inputs.

    Args:
        model_boundary: Real model API and worker.
        area_kind: Supported non-catalog area variant.
    """
    client, worker, _ = model_boundary
    area = {"kind": area_kind}
    if area_kind == "polygonArea":
        uploaded = client.post(
            "/api/processing/polygon-areas",
            headers=HEADERS,
            json={"polygons": [rectangle(0.1, 9.1, 0.5, 9.5)]},
        )
        assert uploaded.status_code == 200, uploaded.text
        area["reference"] = uploaded.json()["polygonArea"]
        with TestClient(client.app, base_url="https://testserver") as other:
            foreign = model_request(other, inputs={"raster": SOURCE, "area": area})
            assert (
                other.post(
                    "/api/processing/model-runs", headers=HEADERS, json=foreign
                ).status_code
                == 409
            )
    body = model_request(client, inputs={"raster": SOURCE, "area": area})
    job = submit(client, body)
    if area_kind == "polygonArea":
        assert (
            client.delete(
                f"/api/processing/polygon-areas/{area['reference']['id']}",
                headers=HEADERS,
            ).status_code
            == 200
        )
        assert submit(client, body)["jobId"] == job["jobId"]
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready
    export = client.get(f"/api/processing/jobs/{job['jobId']}/run-yaml")
    assert export.status_code == 200 and "coordinates:" not in export.text


def test_habitat_admission_retains_both_owned_polygon_roles(
    model_boundary: Any, store: PostgresJobStore
) -> None:
    """Keep independent drawn geometry after release and deny foreign inputs.

    Args:
        model_boundary: Real model HTTP service with authorized raster inputs.
        store: Disposable PostgreSQL job and polygon-input store.
    """
    client, _, _ = model_boundary
    endpoint = "/api/processing/polygon-areas"
    assessment = rectangle(0.1, 9.1, 0.5, 9.5)
    references = rectangle(0.2, 9.2, 0.3, 9.3)

    def upload(browser: TestClient, geometry: dict[str, Any]) -> dict[str, Any]:
        """Upload one browser-owned polygon and return its model input value.

        Args:
            browser: Browser with its own Processing session.
            geometry: Valid GeoJSON polygon to upload.

        Returns:
            Model input carrying only the opaque reference.
        """
        response = browser.post(
            endpoint, headers=HEADERS, json={"polygons": [geometry]}
        )
        assert response.status_code == 200, response.text
        return {"kind": "polygonArea", "reference": response.json()["polygonArea"]}

    area = upload(client, assessment)
    sites = upload(client, references)
    body = model_request(
        client,
        "habitat-condition",
        inputs={
            "stack": {
                "predictors": [{"name": "land_cover", "source": SOURCE}],
                "responses": [{"name": "cover", "source": SOURCE}],
                "categoricalPredictor": "land_cover",
            },
            "area": area,
            "references": sites,
            "habitat_mask": None,
            "preparation": {
                "resampling": {"predictor_0": "nearest", "response_0": "nearest"},
            },
        },
    )
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    with TestClient(client.app, base_url="https://testserver") as other:
        foreign = upload(other, references)
        for role in ("area", "references"):
            response = client.post(
                "/api/processing/model-runs",
                headers=HEADERS,
                json={**body, "inputs": {**body["inputs"], role: foreign}},
            )
            assert response.status_code == 409, response.text
            assert store.find_request(owner, body["requestId"]) is None

    job = submit(client, body)
    for value in (area, sites):
        identifier = value["reference"]["id"]
        assert (
            client.delete(f"{endpoint}/{identifier}", headers=HEADERS).status_code
            == 200
        )
    assert submit(client, body)["jobId"] == job["jobId"]
    claimed = store.claim_next_job()
    assert claimed is not None
    assert claimed["id"] == store.get(job["jobId"], owner)["job_id"]
    queued = ModelRunSpec.model_validate(claimed["spec"]).calculation
    assert isinstance(queued, QueuedHabitat)
    assert queued.polygonArea is not None
    assert queued.polygonArea.geometries == (assessment,)
    assert queued.referencePolygons is not None
    assert queued.referencePolygons.geometries == (references,)
    run_yaml = client.get(f"/api/processing/jobs/{job['jobId']}/run-yaml")
    assert run_yaml.status_code == 200 and "coordinates:" not in run_yaml.text


@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_model_navigation_progress_and_running_cancel(
    model_boundary: Any, monkeypatch: pytest.MonkeyPatch, model_id: str
) -> None:
    """Recover through a new client and cancel after the real native result is written.

    Args:
        model_id: Summary or clip recipe under the same lifecycle contract.
        model_boundary: Model API, native worker and private result storage.
        monkeypatch: Pause the native process after actual numerical execution.
    """
    client, worker, _ = model_boundary
    job = submit(client, model_request(client, model_id))
    identifier = job["jobId"]
    with TestClient(client.app, base_url="https://testserver") as reloaded:
        reloaded.cookies.update(client.cookies)
        assert (
            reloaded.get(f"/api/processing/jobs/{identifier}").json()["status"]
            == "queued"
        )
    if model_id == "raster-clip":
        expected_phase = "checksumming"
        (worker.artifacts.root / "pause-after-output").touch()
        monkeypatch.setattr(
            "eolab_app.processing.raster_operations.clip_process_target", _paused_clip
        )
    else:
        expected_phase = "writing_results"
        monkeypatch.setattr(
            "eolab_app.processing.raster_operations.aggregate_process_target",
            paused_calculation,
        )

    async def exercise() -> None:
        """Cancel once the job API reports the final native phase and block counts."""
        task = asyncio.create_task(worker.run_once())
        try:
            async with asyncio.timeout(15):
                while not list(
                    (worker.artifacts.root / "attempts").glob("*/checkpoint")
                ):
                    await asyncio.sleep(0.05)
            # The child can reach its checkpoint before the next worker heartbeat.
            async with asyncio.timeout(4):
                while True:
                    state = client.get(f"/api/processing/jobs/{identifier}").json()
                    progress = state["progress"]
                    if (
                        progress["phase"] == expected_phase
                        and progress["completed"] is not None
                        and progress["total"] is not None
                    ):
                        break
                    await asyncio.sleep(0.05)
            assert state["status"] == "running"
            assert 0 <= progress["completed"] <= progress["total"]
            assert progress["unit"] == "blocks"
            assert progress["description"] == (
                "Finishing download" if model_id == "raster-clip" else "Writing results"
            )
            stopped = client.post(
                f"/api/processing/jobs/{identifier}/cancel", headers=HEADERS
            )
            assert stopped.json()["status"] == "cancelling"
            await task
            state = client.get(f"/api/processing/jobs/{identifier}").json()
            assert state["status"] == "cancelled" and state["result"] is None
            await worker.cleanup()
            assert not list((worker.artifacts.root / "results").iterdir())
            assert not list((worker.artifacts.root / "attempts").iterdir())
            assert (
                client.get(f"/api/processing/jobs/{identifier}/run-yaml").status_code
                == 200
            )
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(exercise())


def test_duplicate_saved_model_inputs_creates_an_independent_run(
    model_boundary: Any,
) -> None:
    """Run an edited copy without changing its original inputs or summary result.

    Args:
        model_boundary: Real model HTTP, storage and native worker fixture.
    """
    client, worker, _ = model_boundary
    original = submit(client, model_request(client))
    assert client.portal.call(worker.run_once)
    identifier = original["jobId"]
    saved = client.get(f"/api/processing/jobs/{identifier}/invocation").json()
    copied = submit(
        client,
        {
            "requestId": uuid4().hex,
            "model": {
                key: saved["model"][key]
                for key in ("id", "version", "definitionSha256")
            },
            "inputs": saved["inputs"],
            "parameters": {"summary": "mean(a)"},
            "label": "Edited copy",
            "utcOffsetMinutes": 0,
        },
    )
    assert copied["jobId"] != identifier
    assert client.portal.call(worker.run_once)
    assert (
        client.get(f"/api/processing/jobs/{copied['jobId']}").json()["status"]
        == "ready"
    )
    assert client.get(f"/api/processing/jobs/{identifier}/invocation").json() == saved
    assert (
        client.get(f"/api/processing/jobs/{identifier}").json()["result"]["rows"][0][
            "expression"
        ]
        == "sum(a)"
    )


def test_clip_model_download_matches_existing_clip_and_keeps_ownership(
    model_boundary: Any, boundary: Any, store: Any
) -> None:
    """Download a real COG through Models with native values and owned transfer rules.

    Args:
        model_boundary: Real model HTTP, worker and storage composition.
        boundary: Original clip API and mounted raster fixture.
        store: PostgreSQL lifecycle storage for metadata-expiry checks.
    """
    client, worker, _ = model_boundary
    body = model_request(client, "raster-clip")
    job = submit(client, body)
    assert submit(client, body)["jobId"] == job["jobId"]
    flat = clip_inputs(client)
    ordinary_key = uuid4().hex
    ordinary = client.post(
        "/api/processing/raster-clips",
        json={**flat, "requestId": ordinary_key},
        headers=HEADERS,
    )
    assert ordinary.status_code == 202
    assert ordinary.json()["jobId"] != job["jobId"]
    source = {key: flat[key] for key in ("collectionId", "itemId")}
    nested_key = uuid4().hex
    nested_inputs = {"source": source, "selectedBounds": flat["selectedBounds"]}
    nested = client.post(
        "/api/processing/raster-clips",
        json={**nested_inputs, "requestId": nested_key},
        headers=HEADERS,
    )
    assert nested.status_code == 202, nested.text
    for key, inputs, accepted in (
        (ordinary_key, nested_inputs, ordinary),
        (nested_key, flat, nested),
    ):
        retried = client.post(
            "/api/processing/raster-clips",
            json={**inputs, "requestId": key},
            headers=HEADERS,
        )
        assert retried.status_code == 202, retried.text
        assert retried.json()["jobId"] == accepted.json()["jobId"]
    changed = client.post(
        "/api/processing/raster-clips",
        json={"source": source, "wholeRaster": True, "requestId": ordinary_key},
        headers=HEADERS,
    )
    assert changed.status_code == 409, changed.text
    assert changed.json()["detail"]["code"] == "request_conflict"
    assert client.portal.call(worker.run_once)
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready
    result = ready["result"]
    assert (
        result["kind"] == "raster"
        and result["mediaType"] == "image/tiff"
        and "rows" not in result
    )
    download = client.get(result["url"])
    assert (
        download.status_code == 200 and download.headers["content-type"] == "image/tiff"
    )
    assert hashlib.sha256(download.content).hexdigest() == result["sha256"]
    partial = client.get(result["url"], headers={"Range": "bytes=0-15"})
    assert partial.status_code == 206 and partial.content == download.content[:16]
    shared = client.get(f"/api/processing/jobs/{nested.json()['jobId']}").json()
    assert shared["status"] == "ready", shared
    assert not client.portal.call(worker.run_once)
    legacy = client.get(f"/api/processing/jobs/{ordinary.json()['jobId']}").json()
    assert legacy["status"] == "ready", legacy
    assert shared["result"]["sha256"] == legacy["result"]["sha256"]
    with (
        rasterio.MemoryFile(download.content) as file,
        file.open() as clipped,
        rasterio.MemoryFile(
            client.get(legacy["result"]["url"]).content
        ) as original_file,
        original_file.open() as original,
    ):
        assert clipped.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert clipped.transform == original.transform and clipped.crs == original.crs
        assert (
            clipped.dtypes == original.dtypes
            and clipped.scales == (2,)
            and clipped.offsets == (-1,)
        )
        numpy.testing.assert_array_equal(clipped.read(1), original.read(1))
        numpy.testing.assert_array_equal(clipped.read_masks(1), original.read_masks(1))
        assert int(numpy.count_nonzero(clipped.read_masks(1))) == result["validPixels"]
    with TestClient(client.app, base_url="https://testserver") as stranger:
        for suffix in ("", "/result", "/provenance", "/run-yaml"):
            assert (
                stranger.get(f"/api/processing/jobs/{job['jobId']}{suffix}").status_code
                == 404
            )
    run = parse_yaml(
        client.get(f"/api/processing/jobs/{job['jobId']}/run-yaml").content, run=True
    )
    RunDocument.model_validate(run)
    assert run["execution"]["grid"] == legacy["grid"]
    assert "grid" not in run["execution"]["sources"]["raster"]
    assert run["execution"]["numericalPolicy"]["numericInclusion"] == "all_touched"
    assert run["execution"]["outcome"]["raster"]["sha256"] == result["sha256"]
    assert client.get(result["provenanceUrl"]).json()["operation"] == "raster.clip.v1"
    # A shorter metadata lifetime must not break an otherwise available TIFF.
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET metadata_expires_at=now()-interval '1 second' WHERE id=%s",
            (job["jobId"],),
        )
    store.cleanup_candidates()
    assert (
        client.get(f"/api/processing/jobs/{job['jobId']}/run-yaml").status_code == 410
    )
    assert (
        client.get(f"/api/processing/jobs/{job['jobId']}").json()["result"]["kind"]
        == "raster"
    )
    assert client.get(result["url"]).status_code == 200


@pytest.mark.parametrize("model_id", ["raster-summary", "raster-clip"])
def test_new_yaml_recipe_runs_through_http_storage_and_downloads(
    model_boundary: Any, model_id: str
) -> None:
    """New recipe names and bindings require no API, worker or serializer changes.

    Args:
        model_boundary: Real catalog, HTTP, PostgreSQL and native worker composition.
        model_id: Registered operation to reuse in an unfamiliar recipe.
    """
    from model_recipe_support import custom_recipe

    client, worker, service = model_boundary
    definition = custom_recipe(model_id)
    service.model_registry = ModelRegistry((definition,))
    body = model_request(
        client,
        definition.id,
        inputs={
            "habitat": SOURCE,
            "region": {"kind": "selectedArea", "selectedBounds": AREA},
        },
    )
    job = submit(client, body)
    service.model_registry = ModelRegistry(())
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready
    result = ready["result"]
    assert result["name"] == "habitat_result" and result["label"] == "Habitat output"
    downloaded = client.get(result["url"])
    assert downloaded.status_code == 200
    assert hashlib.sha256(downloaded.content).hexdigest() == result["sha256"]
    exported = client.get(f"/api/processing/jobs/{job['jobId']}/run-yaml")
    document = RunDocument.model_validate(parse_yaml(exported.content, run=True))
    assert document.invocation.model.definition == definition
    assert document.invocation.inputs == body["inputs"]
    if model_id == "raster-summary":
        assert result["rows"][0]["expression"] == "mean(a)"


def test_stage_timing_history_only_reads_recent_eligible_owned_jobs(
    store: PostgresJobStore,
) -> None:
    """Only completed runs for this owner, recipe and build contribute anonymous timings.

    Args:
        store: Migrated disposable PostgreSQL database with the production adapter.
    """
    now = datetime.now(timezone.utc)
    build, recipe, operation = "build-1", "a" * 64, "habitat.condition.v1"
    variants = (
        ("owner", build, recipe, operation, "ready", None, 1),
        ("other", build, recipe, operation, "ready", None, 1),
        ("owner", "old", recipe, operation, "ready", None, 1),
        ("owner", build, "b" * 64, operation, "ready", None, 1),
        ("owner", build, recipe, "other", "ready", None, 1),
        ("owner", build, recipe, operation, "failed", None, 1),
        ("owner", build, recipe, operation, "ready", "deleted", 1),
        ("owner", build, recipe, operation, "ready", None, -1),
    )
    # A batch of unrelated tools must not hide the owner's earlier valid observation.
    variants += (("owner", build, recipe, "other", "ready", None, 1),) * 128
    with psycopg.connect(store.conninfo) as db:
        for i, (owner, version, digest, op, status, subscriber, ttl) in enumerate(
            variants
        ):
            identifier = uuid4().hex
            grid = {"width": 12, "height": 13}
            stages = [{"phase": "publishing_outputs", "endedAt": now.isoformat()}]
            summary = {
                "timingWork": {"number": i},
                "grid": grid,
                "operationId": op,
                "model": {"definitionSha256": digest},
                "timingHistory": ["private prior data"],
            }
            db.execute(
                "INSERT INTO processing.jobs (id,expires_at,status,spec,reserved_bytes,summary,progress,operation) "
                "VALUES (%s,%s,%s,%s,0,%s,%s,'model.run.v1')",
                (
                    identifier,
                    now + timedelta(days=ttl),
                    status,
                    Jsonb({"applicationBuild": version}),
                    Jsonb(summary),
                    Jsonb({"stages": stages}),
                ),
            )
            db.execute(
                "INSERT INTO processing.job_subscribers (id,job_id,owner,request_key,status) VALUES (%s,%s,%s,%s,%s)",
                (uuid4().hex, identifier, owner, uuid4().hex, subscriber),
            )
    assert store.recent_model_stage_timings("owner", operation, recipe, build) == [
        {"work": {"number": 0}, "grid": grid, "stages": stages}
    ]


def test_per_polygon_csv_is_downloadable_for_the_submitting_owner(
    model_boundary: Any, boundary: Any
) -> None:
    """Run a published recipe and read the exact source pixel in its downloaded CSV.

    Args:
        model_boundary: Real model HTTP routes, native worker and private publication.
        boundary: Mounted test raster and original-vector Catalog fixture.
    """
    vector_client, _, raster_path, _, _ = boundary
    client, worker, _ = model_boundary
    with rasterio.open(raster_path) as raster:
        x, y = raster.xy(50, 40)
        radius = abs(raster.transform.a) / 4
        expected = raster.read(1)[50, 40]
        crs = raster.crs.to_string()
    path = raster_path.with_name("zones.gpkg")
    write_geopackage_layer(
        path,
        "zones",
        crs=crs,
        geometry=rectangle(x - radius, y - radius, x + radius, y + radius),
    )
    selection = register_selection(vector_client, path)
    body = model_request(
        client,
        "polygon-raster-statistics",
        inputs={"raster": SOURCE, "polygons": {"selection": selection, "fields": {}}},
    )
    run = submit(client, body)
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{run['jobId']}").json()
    assert ready["status"] == "ready", ready
    result = ready["result"]
    assert result["kind"] == "featureTable" and result["featureCount"] == 1
    stages = ready["progress"]["stages"]
    assert [stage["phase"] for stage in stages] == [
        "preparing",
        "opening_inputs",
        "measuring_polygons",
        "finishing_csv",
        "publishing_outputs",
    ]
    assert all(stage["endedAt"] and stage["description"] for stage in stages)
    assert stages[2]["completed"] == stages[2]["total"] == 1
    assert stages[2]["unit"] == "polygon"
    assert stages[-1]["completed"] == stages[-1]["total"] == 2
    download = client.get(result["url"])
    assert download.status_code == 200
    (row,) = csv.DictReader(download.text.splitlines())
    assert row["feature_id"] == "1" and row["valid_pixels"] == "1"
    assert float(row["mean"]) == float(expected)
    with TestClient(client.app, base_url="https://testserver") as stranger:
        assert stranger.get(result["url"]).status_code == 404

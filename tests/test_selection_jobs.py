"""Verify vector selections across Catalog, Jobs, and browser HTTP boundaries."""

import asyncio
import hashlib
import json
import subprocess
import sys
from functools import partial
from pathlib import Path
from typing import Any
from uuid import uuid4
from unittest.mock import AsyncMock

import httpx2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.requests import Request
from starlette.responses import Response

from eolab_app.catalog.folder_access import FolderRule, RULES_KEY
from eolab_app.catalog.job_access import recorded_catalog_session, sign_catalog_request
from eolab_app.catalog_keys import CatalogKeyStore, SESSION_COOKIE
from eolab_app.catalog.stac_api import read_access_item
from eolab_app.catalog_selection import CatalogSelection
from eolab_app.routes.catalog_permissions import create_jobs_catalog_router
from eolab_jobs_protocol.catalog import CatalogSubject
from eolab_app.main import create_app
from eolab_app.routes.vector_sampling import create_vector_sampling_router
from eolab_app.settings import load_settings
from eolab_app.vector.catalog import StacVectorCatalog
from eolab_app.vector.extent_jobs import ExtentJobs
from eolab_app.vector.filters import CatalogVectorFilterRequest, VectorFilter
from eolab_app.vector.lasso import LASSO_EXECUTION_SECONDS
from eolab_app.vector.outline_jobs import OutlineJobs
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector.selection_jobs import SelectionJobs, compare_selection_job
from eolab_app.vector.selection_operation import (
    SelectionMeasurementInput,
    SelectionMeasurementResult,
)
from eolab_app.vector.sources import MountedVectorResolver
from eolab_jobs.client import JobsClient
from job_service.configuration import Settings
from job_service.executor import ExecutionResult
from scheduled_jobs_support import (
    SCHEDULER_TOKEN,
    ScheduledJobsApp,
    scheduled_jobs_app,
    scheduler_api,
)
from test_processing_jobs import store

# Real HTTP Catalog and two polygon features, including a hole and a typed filter.
from test_outline_jobs import fixture_layer_permissions, outline_case

TOKEN = "test-outline-" + "a" * 40
MEASUREMENTS = {
    "matched": 1,
    "total": 2,
}


@pytest.mark.parametrize("case", ["valid", "empty", "wrong-layer", "unadmitted"])
def test_registered_measurement_counts_original_filtered_features(
    outline_case: tuple,
    tmp_path: Path,
    case: str,
) -> None:
    """Count source attributes through the registered operation's native runner.

    Args:
        outline_case: HTTP Catalog and mounted polygons used by outline tests too.
        tmp_path: Readable fixture mount, injected only as deployment configuration.
        case: Valid selection, empty predicate, wrong native layer, or missing worker permission.
    """
    selection, _, url = outline_case
    if case == "empty":
        selection = selection.model_copy(
            update={
                "filter": VectorFilter(
                    rules=[{"field": "selected", "operator": "eq", "value": 99}]
                )
            }
        )
    if case == "wrong-layer":
        selection = selection.model_copy(update={"layerName": "other"})
    descriptor = selection.model_dump(mode="json", by_alias=True)
    command = (
        "from pathlib import Path; from eolab_app.vector import selection_operation as op; "
        f"op.CATALOG_URL={url!r}; op.SCAN_MOUNT=Path({str(tmp_path)!r}); "
        "from job_service.runner import main; main()"
    )
    result = subprocess.run(
        [sys.executable, "-c", command],
        cwd=Path(__file__).parents[1] / "services/jobs",
        input=json.dumps(
            {
                "operation": "vector.selection-measurement.v1",
                "catalogInputs": (
                    []
                    if case == "unadmitted"
                    else fixture_layer_permissions(selection, "analyze")
                ),
                "inputs": {
                    "selection": descriptor,
                },
            }
        ).encode(),
        capture_output=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr.decode()
    reply = json.loads(result.stdout)
    if case == "unadmitted":
        assert reply == {"ok": False}
        assert (
            "This dataset was not admitted for the calculation"
            in result.stderr.decode()
        )
    elif case == "wrong-layer":
        assert reply["ok"]
        assert reply["value"]["measurements"] is None
        assert "identity changed" in reply["value"]["error"]
    elif case == "empty":
        assert reply["ok"]
        assert reply["value"]["measurements"] is None
        assert "No matching polygon" in reply["value"]["error"]
    else:
        measured = SelectionMeasurementResult.model_validate(reply["value"])
        assert measured.error is None
        assert measured.measurements.model_dump() == MEASUREMENTS
        assert "geometry" not in reply["value"]


def test_measurement_contract_rejects_paths_and_inconsistent_results(
    outline_case: tuple,
) -> None:
    """Reject source substitutions and malformed native/HTTP measurement results.

    Args:
        outline_case: Authorized fixture descriptor.
    """
    selection, _, _ = outline_case
    for extra in ({"path": "/private"}, {"url": "http://elsewhere"}, {"geometry": {}}):
        with pytest.raises(ValueError):
            SelectionMeasurementInput(selection=selection, **extra)
    for result in (
        {},
        {"measurements": MEASUREMENTS, "error": "bad"},
        {"measurements": {**MEASUREMENTS, "matched": 3}},
        {"measurements": {**MEASUREMENTS, "matched": 0}},
    ):
        with pytest.raises(ValueError):
            SelectionMeasurementResult.model_validate(result)


@pytest.mark.parametrize(
    "outcome",
    [
        "success",
        "guarded",
        "empty",
        "full",
        "unauthorized",
        "restart",
        "expired",
        "timed_out",
        "failed",
    ],
)
def test_application_selects_only_through_jobs(
    outline_case: tuple,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    configured_environment: None,
    version_file_path: Path,
    outcome: str,
) -> None:
    """Preserve public selection results and errors through real app composition.

    Args:
        outline_case: Real authorized source and HTTP Catalog.
        tmp_path: Mounted fixture root.
        monkeypatch: Isolated app deployment settings.
        configured_environment: Complete application environment.
        version_file_path: Application version fixture.
        outcome: Jobs completion, rejection, or lifecycle failure.
    """
    selection, _, catalog_url = outline_case
    monkeypatch.setenv("CATALOG_INTERNAL_URL", catalog_url)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    job_id = str(uuid4())
    calls: list[httpx2.Request] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Return Jobs protocol responses without replacing application logic.

        Args:
            request: Authenticated request to the internal Jobs host.

        Returns:
            Controlled lifecycle state or operation result.
        """
        calls.append(request)
        assert request.url.host == "jobs"
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        if outcome in {"full", "unauthorized"}:
            return httpx2.Response(503 if outcome == "full" else 401)
        if request.method == "DELETE":
            return httpx2.Response(204)
        if outcome == "restart" and request.method == "GET":
            return httpx2.Response(404)
        if request.url.path.endswith("/result"):
            value = (
                {"error": "No matching polygon features; change the filter"}
                if outcome == "empty"
                else {"measurements": MEASUREMENTS}
            )
            return httpx2.Response(200, json={"jobId": job_id, "value": value})
        status = (
            outcome if outcome in {"expired", "timed_out", "failed"} else "succeeded"
        )
        return httpx2.Response(202, json={"jobId": job_id, "status": status})

    catalog_transport = None
    if outcome == "guarded":
        item = httpx2.get(
            f"{catalog_url}/collections/{selection.collection_id}/items/{selection.item_id}"
        ).json()
        item["properties"][RULES_KEY] = [FolderRule(groups=("basins",)).model_dump()]
        catalog_transport = httpx2.MockTransport(
            lambda _: httpx2.Response(200, json=item)
        )
        monkeypatch.setattr(
            CatalogKeyStore,
            "active_groups",
            lambda self, token: frozenset({"basins"} if token == "holder" else ()),
        )
    app = create_app(
        version_file_path,
        jobs_transport=httpx2.MockTransport(respond),
        catalog_transport=catalog_transport,
    )
    with TestClient(app) as browser:
        if outcome == "guarded":
            browser.cookies.set(SESSION_COOKIE, "holder")
        response = browser.post(
            "/api/vector-sampling/areas",
            json={
                "collectionId": selection.collection_id,
                "itemId": selection.item_id,
                "filter": selection.filter.model_dump(mode="json"),
            },
        )
    if outcome in {"success", "guarded"}:
        assert response.status_code == 200, response.text
    payload = json.loads(calls[0].content)
    assert payload["operation"] == "vector.selection-measurement.v1"
    assert payload["inputs"] == {
        "selection": selection.model_dump(mode="json", by_alias=True),
        "uploadOwner": None,
    }
    assert payload["priority"] > -10
    assert payload["executionTimeoutSeconds"] == 15
    assert payload["queueTimeoutSeconds"] == 30
    assert TOKEN not in response.text and str(tmp_path) not in response.text
    if outcome in {"success", "guarded"}:
        assert response.json() == {
            **MEASUREMENTS,
            "selection": selection.model_dump(mode="json", by_alias=True),
            "filter": selection.filter.model_dump(mode="json"),
            "label": selection.item_id,
        }
        assert calls[-1].method == "DELETE"
    else:
        assert response.status_code == 409, response.text
        expected = {
            "empty": "No matching",
            "full": "busy or unavailable",
            "unauthorized": "unavailable",
            "restart": "unavailable",
            "expired": "waited too long",
            "timed_out": "time budget",
            "failed": "could not be counted",
        }[outcome]
        assert expected in response.text


@pytest.mark.parametrize(
    "route_suffix, executor_name, executor_type",
    [
        pytest.param("/areas", "selection_executor", SelectionJobs, id="measurement"),
        pytest.param("/extent", "extent_executor", ExtentJobs, id="extent"),
    ],
)
@pytest.mark.parametrize("status", ["queued", "running"])
def test_route_disconnect_cancels_only_its_job(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
    status: str,
    route_suffix: str,
    executor_name: str,
    executor_type: type[SelectionJobs] | type[ExtentJobs],
) -> None:
    """Propagate the route's disconnect to the exact admitted Jobs identity.

    Args:
        outline_case: Real catalog descriptor and source.
        tmp_path: Fixture source mount.
        status: State when the browser connection is lost.
        route_suffix: Selection or extent endpoint under the vector sampling router.
        executor_name: Service constructor keyword for that endpoint's Jobs adapter.
        executor_type: Production Jobs adapter that owns the submitted operation.
    """
    selection, _, url = outline_case

    async def scenario() -> None:
        """Disconnect during admission, then verify cancellation and deletion."""
        admitted, disconnected, release = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        job_id = str(uuid4())
        calls: list[tuple[str, str]] = []

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Keep the admission response in flight until the browser leaves.

            Args:
                request: Jobs lifecycle request.

            Returns:
                The admitted job or its cancellation acknowledgement.
            """
            calls.append((request.method, request.url.path))
            if request.url.path == "/api/jobs":
                admitted.set()
                await release.wait()
                return httpx2.Response(202, json={"jobId": job_id, "status": status})
            if request.url.path.endswith("/cancel"):
                return httpx2.Response(
                    200, json={"jobId": job_id, "status": "cancelled"}
                )
            return httpx2.Response(204)

        async def receive() -> dict[str, Any]:
            """Wait for the browser disconnect message.

            Returns:
                The ASGI disconnect event.
            """
            await disconnected.wait()
            return {"type": "http.disconnect"}

        async with (
            httpx2.AsyncClient() as catalog_http,
            httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as job_http,
        ):
            service = VectorSamplingService(
                StacVectorCatalog(catalog_http, url),
                MountedVectorResolver(tmp_path),
                **{executor_name: executor_type(JobsClient(job_http, TOKEN))},
            )
            router = create_vector_sampling_router(service)
            endpoint = next(
                route.endpoint
                for route in router.routes
                if route.path.endswith(route_suffix)
            )
            task = asyncio.create_task(
                endpoint(
                    CatalogVectorFilterRequest(
                        collectionId=selection.collection_id,
                        itemId=selection.item_id,
                        filter=selection.filter,
                    ),
                    Request({"type": "http"}, receive),
                    Response(),
                )
            )
            await asyncio.wait_for(admitted.wait(), 5)
            disconnected.set()
            release.set()
            from fastapi import HTTPException

            with pytest.raises(HTTPException) as failure:
                await asyncio.wait_for(task, 5)
            assert failure.value.status_code == 499
        assert calls[-2:] == [
            ("POST", f"/api/jobs/{job_id}/cancel"),
            ("DELETE", f"/api/jobs/{job_id}"),
        ]

    asyncio.run(scenario())


@pytest.mark.parametrize(
    ("ceiling", "expected_timeout"), [(30, 30), (300, 50), (39.5, 39), (0.9, 0.9)]
)
def test_lasso_respects_jobs_timeout_ceiling(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    scheduled_jobs_app: ScheduledJobsApp,
    ceiling: float,
    expected_timeout: float,
) -> None:
    """Admit a Lasso comparison and give its worker the allowed execution budget.

    Args:
        configured_environment: Application deployment settings.
        version_file_path: Version supplied to the application settings loader.
        monkeypatch: Configure the ceiling and observe the admitted worker.
        scheduled_jobs_app: Jobs service connected to the shared scheduler.
        ceiling: Operator's maximum Jobs timeout in seconds.
        expected_timeout: Execution time granted to this Lasso worker.
    """
    monkeypatch.setenv("JOBS_MAX_TIMEOUT_SECONDS", str(ceiling))
    settings = load_settings(version_file_path)
    jobs = scheduled_jobs_app(
        Settings(
            callers={"eolab": hashlib.sha256(TOKEN.encode()).hexdigest()},
            execution_seconds=min(20, ceiling),
            queue_seconds=min(30, ceiling),
            max_timeout_seconds=ceiling,
        )
    )
    execution_timeouts: list[float] = []

    async def execute(
        payload: bytes, cancel: asyncio.Event, timeout: float
    ) -> ExecutionResult:
        """Record the execution budget granted to the native worker.

        Args:
            payload: Jobs operation and input descriptor.
            cancel: Worker cancellation signal.
            timeout: Execution budget granted by Jobs admission.

        Returns:
            The registered operation's completion acknowledgment.
        """
        execution_timeouts.append(timeout)
        return ExecutionResult("succeeded", {"error": None})

    monkeypatch.setattr("job_service.manager.run_job", execute)

    async def select() -> None:
        """Submit and reap the comparison through the real Jobs manager."""
        async with (
            jobs.router.lifespan_context(jobs),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=jobs)) as client,
        ):
            await compare_selection_job(
                JobsClient(
                    client,
                    settings.jobs_token,
                    data_headers=partial(sign_catalog_request, SCHEDULER_TOKEN),
                ),
                "a" * 64,
                LASSO_EXECUTION_SECONDS,
                max_timeout_seconds=settings.jobs_max_timeout_seconds,
            )

    with recorded_catalog_session(CatalogSubject(), None):
        asyncio.run(select())
    assert execution_timeouts == [expected_timeout]


def test_users_queue_selections_ahead_of_waiting_outlines(
    outline_case: tuple,
    monkeypatch: pytest.MonkeyPatch,
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
) -> None:
    """Use the real Jobs HTTP manager to queue users, cancel one, and order work.

    Args:
        outline_case: Valid path-free selection and expected outline.
        monkeypatch: Replaces only native execution with a controlled slow worker.
        scheduled_jobs_app: Jobs service connected to the shared scheduler.
        scheduler_api: Private Jobs endpoint that checks the fixture catalog.
    """
    selection, outline, url = outline_case

    async def scenario() -> None:
        """Hold one execution while several independent callers submit work."""
        entered, release = asyncio.Event(), asyncio.Event()
        executed: list[str] = []

        async def execute(
            payload: bytes, cancel: asyncio.Event, timeout: float
        ) -> ExecutionResult:
            """Model one bounded native call while leaving scheduling to Jobs.

            Args:
                payload: Registered operation validated by Jobs admission.
                cancel: Execution cancellation signal.
                timeout: Applied execution deadline.

            Returns:
                A small valid operation result after the controlled wait.
            """
            operation = json.loads(payload)["operation"]
            executed.append(operation)
            if len(executed) == 1:
                entered.set()
                await release.wait()
            if operation == "vector.outline.v1":
                return ExecutionResult("succeeded", json.loads(json.dumps(outline)))
            return ExecutionResult("succeeded", {"measurements": MEASUREMENTS})

        monkeypatch.setattr("job_service.manager.run_job", execute)
        jobs_app = scheduled_jobs_app(
            Settings(callers={"eolab": hashlib.sha256(TOKEN.encode()).hexdigest()})
        )
        async with (
            jobs_app.router.lifespan_context(jobs_app),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=jobs_app)) as http,
            httpx2.AsyncClient() as stac,
        ):
            scheduler_api.include_router(
                create_jobs_catalog_router(
                    SCHEDULER_TOKEN,
                    partial(read_access_item, stac, url),
                    lambda _: AsyncMock(return_value=False),
                )
            )
            adapter = SelectionJobs(JobsClient(http, TOKEN))
            display = OutlineJobs(JobsClient(http, TOKEN))
            first = asyncio.create_task(adapter(selection))
            await asyncio.wait_for(entered.wait(), 5)
            pending_outline = asyncio.create_task(display(selection))
            requests = [asyncio.create_task(adapter(selection)) for _ in range(4)]
            try:
                async with asyncio.timeout(5):
                    while True:
                        response = await http.get(
                            "http://jobs/api/jobs",
                            headers={"Authorization": f"Bearer {TOKEN}"},
                        )
                        records = response.json()["jobs"]
                        if len(records) == 6:
                            break
                        await asyncio.sleep(0.01)
                assert sum(record["status"] == "queued" for record in records) == 5
                requests[0].cancel()
                with pytest.raises(asyncio.CancelledError):
                    await requests[0]
                release.set()
                results = await asyncio.wait_for(
                    asyncio.gather(first, *requests[1:]), 5
                )
                assert results == [MEASUREMENTS] * 4
                assert await pending_outline == json.loads(json.dumps(outline))
                assert executed == ["vector.selection-measurement.v1"] * 4 + [
                    "vector.outline.v1"
                ]
                response = await http.get(
                    "http://jobs/api/jobs", headers={"Authorization": f"Bearer {TOKEN}"}
                )
                assert response.json()["jobs"] == []
            finally:
                release.set()
                for task in [first, pending_outline, *requests]:
                    task.cancel()
                await asyncio.gather(
                    first, pending_outline, *requests, return_exceptions=True
                )

    asyncio.run(scenario())

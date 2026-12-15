"""Exercise diagnostic execution and its real ASGI proxy boundary."""

import ast
import asyncio
import json
import subprocess
import sys
import time
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from eolab_app.catalog.data_permissions import (
    CatalogPermissionDenied,
    require_catalog_use,
)
from eolab_app.catalog.folder_access import FolderRule, RULES_KEY
from eolab_app.catalog.data_permissions import GrantLookup
from eolab_app.routes.catalog_permissions import create_jobs_catalog_router
from eolab_jobs_protocol.catalog import (
    CATALOG_USES,
    CatalogSubject,
    JobCatalogAccess,
    encode_catalog_request,
    worker_catalog_access,
)
from job_service.executor import ExecutionResult
from job_service.app import create_app
from job_service.manager import JobManager
from eolab_app.main import create_app as create_eolab
from eolab_app.routes.jobs_proxy import create_jobs_proxy_router

from scheduled_jobs_support import (
    SCHEDULER_TOKEN,
    ScheduledJobsApp,
    scheduled_jobs_app,
    scheduler_api,
)
from test_processing_jobs import store

JOB = str(uuid4())
ARTIFACT = str(uuid4())
SUBMISSION = {
    "operation": "diagnostic.v1",
    "inputs": {"mode": "normal", "value": [10, 20, 30]},
    "priority": 10,
}
TOKEN = "a" * 48
KEY = {"Idempotency-Key": "demo-1", "Authorization": f"Bearer {TOKEN}"}
BASE = "/api/jobs"


@pytest.fixture(autouse=True)
def callers(monkeypatch: pytest.MonkeyPatch) -> None:
    """Configure one isolated test caller.

    Args:
        monkeypatch: Environment isolation fixture.
    """
    monkeypatch.setenv("JOBS_CALLERS", json.dumps({"alice": TOKEN, "bob": "b" * 48}))


def wait_for(client: TestClient, job_id: str, expected: str) -> dict:
    """Wait briefly for an authoritative lifecycle state.

    Args:
        client: Running API test client.
        job_id: Submitted job identity.
        expected: Desired status.

    Returns:
        Matching status response.

    Raises:
        AssertionError: If the state never arrives.
    """
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        response = client.get(f"{BASE}/{job_id}", headers=KEY)
        assert response.status_code == 200, response.text
        snapshot = response.json()
        if snapshot["status"] == expected:
            return snapshot
        time.sleep(0.02)
    raise AssertionError(snapshot)


@pytest.mark.parametrize("through_proxy", [False, True])
def test_success_lifecycle_through_real_boundary(
    through_proxy: bool, scheduled_jobs_app: ScheduledJobsApp
) -> None:
    """Execute and retrieve results directly and through the existing proxy.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
        through_proxy: Whether to exercise the HTTP composition boundary.
    """
    service = scheduled_jobs_app()
    if through_proxy:
        upstream = httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service))

        @asynccontextmanager
        async def lifespan(app: FastAPI) -> AsyncIterator[None]:
            """Start the real service on the proxy loop and close its client.

            Args:
                app: Proxy application.

            Yields:
                Control while both components are available.
            """
            async with service.router.lifespan_context(service), upstream:
                yield

        app = FastAPI(lifespan=lifespan)
        app.include_router(create_jobs_proxy_router(upstream))
    else:
        app = service
    with TestClient(app) as browser:
        assert browser.get(f"{BASE}/health").json()["acceptsJobs"]
        response = browser.post(BASE, json=SUBMISSION, headers=KEY)
        assert response.status_code == 202, response.text
        job_id = response.json()["jobId"]
        assert response.headers["location"] == f"{BASE}/{job_id}"
        wait_for(browser, job_id, "succeeded")
        assert browser.get(f"{BASE}/{job_id}/result", headers=KEY).json()["value"] == {
            "value": [10, 20, 30]
        }
        assert (
            browser.post(BASE, json=SUBMISSION, headers=KEY).json()["jobId"] == job_id
        )
        assert browser.get(BASE, headers=KEY).json()["jobs"][0]["jobId"] == job_id
        for suffix in ("events", f"artifacts/{ARTIFACT}"):
            assert (
                browser.get(f"{BASE}/{job_id}/{suffix}", headers=KEY).status_code == 501
            )
        assert browser.delete(f"{BASE}/{job_id}", headers=KEY).status_code == 204
        assert browser.get(f"{BASE}/{job_id}", headers=KEY).status_code == 404


@pytest.mark.parametrize("admin", [False, True])
def test_vector_job_rechecks_catalog_access_on_retry_and_result(
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
    admin: bool,
) -> None:
    """Check direct Jobs calls, the admitted native scope, and revocation before delivery.

    Args:
        scheduled_jobs_app: Standalone Jobs HTTP service using the disposable PostgreSQL scheduler.
        scheduler_api: Internal application receiving service-authenticated policy checks.
        monkeypatch: Replace the GIS calculation with an observable scoped read.
        admin: Exercise the administrator override of a disabled action.
    """
    collection, identifier = "eolab-mounted-vectors", "boundaries"
    rule = FolderRule(groups=("basins",), analyze="key_required").model_dump(
        mode="json"
    )
    if admin:
        rule.update(admin_group="basins", analyze="disabled")
    item = {
        "collection": collection,
        "id": identifier,
        "properties": {RULES_KEY: [rule]},
        "assets": {"data": {}},
    }
    subject = CatalogSubject(catalog="a" * 64)
    valid = True

    async def lookup(requested_collection: str, requested_item: str) -> dict | None:
        """Return the fixture policy only for the selected original layer."""
        return (
            item
            if (requested_collection, requested_item) == (collection, identifier)
            else None
        )

    def grants(candidate: CatalogSubject) -> GrantLookup:
        """Recognize the submitting viewer until their key is revoked."""
        return AsyncMock(return_value=valid and candidate == subject)

    async def execute(
        payload: bytes, cancel: asyncio.Event, timeout: float
    ) -> ExecutionResult:
        """Read the admitted source and return the feature count measured by this fixture."""
        work = json.loads(payload)
        assert subject.catalog.encode() not in payload
        with worker_catalog_access(CATALOG_USES.validate_python(work["catalogInputs"])):
            assert await require_catalog_use(item)
            with pytest.raises(CatalogPermissionDenied):
                await require_catalog_use({**item, "id": "other"})
            with pytest.raises(CatalogPermissionDenied):
                await require_catalog_use(item, "downloads")
        return ExecutionResult(
            "succeeded", {"extent": {"matched": 3, "bbox": [0, 0, 1, 1]}}
        )

    scheduler_api.include_router(
        create_jobs_catalog_router(SCHEDULER_TOKEN, lookup, grants)
    )
    monkeypatch.setattr("job_service.manager.run_job", execute)
    data = json.dumps(
        {
            "operation": "vector.selection-extent.v1",
            "inputs": {
                "selection": {
                    "collectionId": collection,
                    "itemId": identifier,
                    "assetKey": "data",
                    "layerName": "areas",
                    "filter": {},
                }
            },
        }
    ).encode()
    headers = {**KEY, "Content-Type": "application/json"}

    def authorized(method: str, path: str, body: bytes = b"") -> dict[str, str]:
        """Sign exactly the request sent to the standalone Jobs API."""
        return {
            **headers,
            "X-EOLab-Catalog": encode_catalog_request(
                SCHEDULER_TOKEN, method, path, body, JobCatalogAccess(subject=subject)
            ),
        }

    with TestClient(scheduled_jobs_app()) as client:
        assert client.post(BASE, content=data, headers=headers).status_code == 403
        submitted = client.post(
            BASE, content=data, headers=authorized("POST", BASE, data)
        )
        assert submitted.is_success, submitted.text
        job = submitted.json()["jobId"]
        wait_for(client, job, "succeeded")
        url = f"{BASE}/{job}/result"
        assert (
            client.get(url, headers=authorized("GET", url)).json()["value"]["extent"][
                "matched"
            ]
            == 3
        )
        assert client.get(url, headers=KEY).status_code == 403
        valid = False
        assert client.get(url, headers=authorized("GET", url)).status_code == 403
        assert (
            client.post(
                BASE, content=data, headers=authorized("POST", BASE, data)
            ).status_code
            == 403
        )


def test_discovery_docs_and_schemas(monkeypatch: pytest.MonkeyPatch) -> None:
    """Serve discovery and docs without starting a dispatcher when no scheduler is configured.

    Args:
        monkeypatch: Remove the scheduler credential and observe dispatcher startup.
    """
    monkeypatch.delenv("JOBS_SCHEDULER_TOKEN", raising=False)
    dispatch = AsyncMock()
    monkeypatch.setattr(JobManager, "_dispatch", dispatch)
    with TestClient(create_app()) as client:
        health = client.get(f"{BASE}/health").json()
        assert health == {
            "service": "jobs",
            "mode": "ephemeral",
            "ready": True,
            "acceptsJobs": False,
            "apiVersion": "0.2.0",
        }
        assert (
            client.get(f"{BASE}/operations").json()["operations"][0]["name"]
            == "diagnostic.v1"
        )
        assert f"{BASE}/openapi.json" in client.get(f"{BASE}/docs").text
        schema = client.get(f"{BASE}/openapi.json").json()
        assert schema["info"]["version"] == health["apiVersion"]
        post = schema["paths"][BASE]["post"]
        assert "401" in post["responses"]
        assert "202" in post["responses"]
        assert post["security"] == [{"HTTPBearer": []}]
        assert post["parameters"][0]["name"] == "Idempotency-Key"
        assert post["parameters"][0]["required"]
        models = schema["components"]["schemas"]
        assert models["SubmitJob"]["additionalProperties"] is False
        assert set(models["UpdateJob"]["properties"]) == {"priority"}
        assert "timed_out" in models["JobSnapshot"]["properties"]["status"]["enum"]
    dispatch.assert_not_called()


def test_submission_boundary() -> None:
    """Reject malformed requests before admission without exposing raw inputs."""
    client = TestClient(create_app())
    cases = {
        "missing-idempotency-key": (SUBMISSION, {"Authorization": f"Bearer {TOKEN}"}),
        "boolean-priority": ({**SUBMISSION, "priority": True}, KEY),
        "priority-range": ({**SUBMISSION, "priority": 1001}, KEY),
        "supplied-owner": ({**SUBMISSION, "owner": "other"}, KEY),
        "execution-timeout": ({**SUBMISSION, "executionTimeoutSeconds": 0}, KEY),
        "queue-timeout": ({**SUBMISSION, "queueTimeoutSeconds": -1}, KEY),
        "inputs-type": ({**SUBMISSION, "inputs": []}, KEY),
        "operation-path": ({**SUBMISSION, "operation": "../code.py"}, KEY),
    }
    for case, (body, headers) in cases.items():
        client.cookies.clear()
        response = client.post(BASE, json=body, headers=headers)
        assert response.status_code == 422, case
        assert response.json()["error"]["code"] == "invalid_request", case


def test_invalid_job_identity_or_listing() -> None:
    """Reject invalid job identifiers, listing limits and statuses at the HTTP boundary."""
    client = TestClient(create_app())
    for path in (
        f"{BASE}?limit=0",
        f"{BASE}?limit=101",
        f"{BASE}?status=unknown",
        f"{BASE}/not-a-uuid",
    ):
        client.cookies.clear()
        assert client.get(path, headers=KEY).status_code == 422, path


def test_unknown_method_path_and_body_limit() -> None:
    """Keep direct container errors structured and reject oversized bodies."""
    client = TestClient(create_app())
    assert client.put(BASE, json={}).json()["error"]["code"] == "method_not_allowed"
    assert client.get(f"{BASE}/not/a/route").json()["error"]["code"] == "not_found"
    response = client.post(BASE, content=b"x" * 65537, headers=KEY)
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "request_too_large"
    assert (
        client.post(
            BASE, content="{broken", headers={**KEY, "Content-Type": "application/json"}
        ).status_code
        == 422
    )


def test_composed_eolab_routes_to_independent_service(
    configured_environment: None, version_file_path: Path
) -> None:
    """The public prefix reaches the standalone service, not frontend fallback."""
    app = create_eolab(
        version_file_path, jobs_transport=httpx2.ASGITransport(app=create_app())
    )
    client = TestClient(app)
    assert client.get(f"{BASE}/health").json()["mode"] == "ephemeral"
    assert (
        client.get(f"{BASE}/operations").json()["operations"][0]["name"]
        == "diagnostic.v1"
    )
    assert client.get(f"{BASE}/docs").status_code == 200
    assert client.get(f"{BASE}/openapi.json").json()["info"]["version"] == "0.2.0"
    assert client.get("/healthz").status_code == 200
    assert "/api/processing/jobs" in app.openapi()["paths"]
    assert not any(path.startswith(BASE) for path in app.openapi()["paths"])


def test_proxy_is_bounded_and_forwards_only_explicit_bearer_credentials() -> None:
    """Only the fixed prefix and minimal API headers cross the new HTTP edge."""
    seen = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Capture the request and simulate a bounded service response.

        Args:
            request: Outbound HTTP request.

        Returns:
            Stub result, oversized body or attempted redirect.
        """
        seen.append(request)
        if request.url.path.endswith("/health"):
            return httpx2.Response(200, content=b"x" * 1048577)
        if request.url.path.endswith("/docs"):
            return httpx2.Response(302, headers={"Location": "http://private/"})
        return httpx2.Response(
            501,
            json={"error": {"code": "not_implemented", "message": "stub"}},
            headers={"Set-Cookie": "unsafe=1"},
        )

    app = FastAPI()
    app.include_router(
        create_jobs_proxy_router(
            httpx2.AsyncClient(transport=httpx2.MockTransport(respond))
        )
    )
    browser = TestClient(app)
    response = browser.post(
        BASE,
        json=SUBMISSION,
        headers={**KEY, "Cookie": "session=private", "Authorization": "Bearer private"},
    )
    assert response.status_code == 501
    assert "set-cookie" not in response.headers
    assert seen[0].url.host == "jobs"
    assert seen[0].url.path == BASE
    assert seen[0].headers["idempotency-key"] == "demo-1"
    assert "cookie" not in seen[0].headers
    assert seen[0].headers["authorization"] == "Bearer private"
    assert browser.get(f"{BASE}/health").json()["error"]["code"] == "response_too_large"
    assert browser.get(f"{BASE}/docs").status_code == 502
    count = len(seen)
    assert browser.post(BASE, content=b"x" * 65537).status_code == 413
    assert browser.get(f"{BASE}/%2e%2e/private").status_code == 404
    assert len(seen) == count


def test_jobs_outage_is_local(
    configured_environment: None, version_file_path: Path
) -> None:
    """Job service absence does not break application creation or normal health."""

    def unavailable(request: httpx2.Request) -> httpx2.Response:
        """Simulate a disconnected internal service.

        Args:
            request: Job service request.

        Raises:
            httpx2.ConnectError: Always, to model an outage.
        """
        raise httpx2.ConnectError("private hostname", request=request)

    app = create_eolab(
        version_file_path, jobs_transport=httpx2.MockTransport(unavailable)
    )
    client = TestClient(app)
    assert client.get("/healthz").status_code == 200
    response = client.get(f"{BASE}/health")
    assert response.status_code == 502
    assert "private hostname" not in response.text


def test_operation_discovery_does_not_require_application_client_or_native_libraries() -> (
    None
):
    """Start Jobs discovery with the app client and GIS imports explicitly unavailable."""
    root = Path(__file__).parents[1]
    script = '''
import sys
from importlib.abc import MetaPathFinder

class WorkerImportBoundary(MetaPathFinder):
    """Reject app-only and native packages during operation discovery."""

    def find_spec(self, fullname: str, path: object = None, target: object = None) -> None:
        """Allow only imports available before a Jobs native operation executes.

        Args:
            fullname: Fully qualified package requested by the importer.
            path: Parent package search path, unused by this boundary.
            target: Reload target, unused by this boundary.

        Returns:
            None so ordinary finders locate permitted modules.

        Raises:
            ModuleNotFoundError: If discovery imports the app client or native GIS.
        """
        if fullname.split(".", 1)[0] in {
            "eolab_jobs", "fiona", "rasterio", "osgeo", "numpy", "pyproj", "shapely"
        }:
            raise ModuleNotFoundError(f"Unavailable in worker discovery: {fullname}")
        return None

sys.meta_path.insert(0, WorkerImportBoundary())
from job_service.operations_registry import OPERATIONS
from job_service.app import create_app

operation = OPERATIONS["vector.field-calculation.v1"]
source = {"collectionId": "eolab-mounted-vectors", "itemId": "areas"}
inputs = operation.input_model.model_validate({"source": source, "calculatedFields": []})
assert inputs.source.item_id == "areas"
assert operation.describe().name == "vector.field-calculation.v1"
assert create_app().openapi()["info"]["title"]
'''
    completed = subprocess.run(
        [sys.executable, "-c", script],
        cwd=root / "services/jobs",
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert completed.returncode == 0, completed.stderr


def test_scheduler_has_only_explicit_operation_registration_edge() -> None:
    """Only registration imports the approved domain operation, never services."""
    root = Path(__file__).parents[1]
    for path in (root / "services/jobs/job_service").rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            imports = (
                [alias.name for alias in node.names]
                if isinstance(node, ast.Import)
                else ([node.module or ""] if isinstance(node, ast.ImportFrom) else [])
            )
            if path.name == "operations_registry.py":
                imports = [
                    name
                    for name in imports
                    if name
                    not in {
                        "eolab_app.vector.outline_operation",
                        "eolab_app.vector.selection_operation",
                        "eolab_app.vector.extent_operation",
                        "eolab_app.vector.field_calculation_operation",
                        "eolab_app.vector.parcel_models",
                        "eolab_app.vector.parcel_operation",
                    }
                ]
            assert not any(
                name.startswith(
                    (
                        "eolab_app",
                        "eolab_infrastructure",
                        "fiona",
                        "rasterio",
                        "psycopg",
                    )
                )
                for name in imports
            )
    dockerfile = (root / "services/jobs/Dockerfile").read_text()
    assert "USER jobs" in dockerfile
    assert "COPY src/eolab_app/" in dockerfile
    assert "COPY src/eolab_infrastructure/" in dockerfile
    compose = (
        (root / "docker-compose.yml")
        .read_text()
        .split("  jobs:\n", 1)[1]
        .split("  app:\n", 1)[0]
    )
    assert "dockerfile: services/jobs/Dockerfile" in compose
    assert "read_only: true" in compose
    assert "depends_on:" not in compose and "ports:" not in compose
    assert "target: /scan-source" in compose
    assert "mem_limit: 2g" in compose
    operation = (root / "src/eolab_app/vector/outline_operation.py").read_text()
    assert "VectorSamplingService" not in operation
    assert "geoserver" not in operation.lower()
    selection_operation = (root / "src/eolab_app/vector/selection_operation.py").read_text()
    assert "VectorSamplingService" not in selection_operation
    assert "geoserver" not in selection_operation.lower()
    sampling = (root / "src/eolab_app/vector/sampling.py").read_text()
    assert "run_bounded_process" not in sampling and "Semaphore" not in sampling


def test_jobs_pins_reuse_reviewed_application_resolution() -> None:
    """GIS operation packaging introduces no independent dependency resolution."""
    root = Path(__file__).parents[1]
    jobs = {
        line
        for line in (root / "services/jobs/requirements.txt").read_text().splitlines()
        if line and not line.startswith("#")
    }
    assert jobs == {"-r ../../deployment/application-runtime-requirements.txt"}

"""Exercise Jobs-only outlines across Catalog, native and HTTP boundaries."""

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
import json
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx2
import fiona
import pytest
from fastapi.testclient import TestClient
from shapely.geometry import Polygon, box, mapping, shape

from eolab_app.catalog.geopackage import build_stac_items
from eolab_jobs_protocol.catalog import WorkerAction
from eolab_app.catalog_selection import CatalogSelection
from eolab_app.catalog.copy_files import CatalogCopyFiles
from eolab_app.mounted_data import LocalDataset
from eolab_app.vector.catalog import StacVectorCatalog
from eolab_app.vector.filters import CatalogVectorFilterRequest, VectorFilter
from eolab_app.vector.geometry import build_outline
from eolab_app.vector.outline_jobs import OutlineJobs
from eolab_jobs.client import JobsClient
from eolab_app.settings import load_settings
from eolab_app.main import create_app
from eolab_app.vector.outline_operation import OutlineInput
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector.sources import MountedVectorResolver
from eolab_app.vector.selection_source import resolve_selection
from eolab_app.vector.errors import VectorConflictError
from job_service.operations_registry import vector_catalog_inputs


def test_outline_only_displays_the_target_of_an_intersection(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
) -> None:
    """An outline uses analysis rights for its boundary and display rights for its target.

    Args:
        outline_case: A public catalog polygon descriptor.
    """
    selection, _, _ = outline_case
    boundary = selection.model_copy(update={"item_id": "analysis-boundary"})
    predicate = VectorFilter.model_validate(
        {
            "rules": [
                {
                    "operator": "intersects",
                    "layerId": str(uuid4()),
                    "source": boundary,
                }
            ]
        }
    )
    inputs = OutlineInput(
        selection=selection.model_copy(update={"filter": predicate}), locationsOnly=True
    )
    uses = [
        use.model_dump(exclude_none=True)
        for use in vector_catalog_inputs("vector.outline.v1", inputs)
    ]
    assert uses == fixture_layer_permissions(
        selection, "view"
    ) + fixture_layer_permissions(boundary, "analyze")


def test_outline_result_display_byte_budget() -> None:
    """Accept the producer's exact byte boundary and reject one extra byte."""
    from eolab_app.vector.display_geometry import MAX_DISPLAY_BYTES
    from eolab_app.vector.outline_operation import (
        MAX_OUTLINE_GEOMETRY_BYTES,
        OutlineResult,
    )

    assert MAX_OUTLINE_GEOMETRY_BYTES == MAX_DISPLAY_BYTES
    geometry = {"type": "FeatureCollection", "features": [], "padding": ""}
    overhead = len(json.dumps(geometry, separators=(",", ":")).encode())
    geometry["padding"] = " " * (MAX_DISPLAY_BYTES - overhead)
    OutlineResult(geometry=geometry, bbox=(0, 0, 1, 1))
    geometry["padding"] += " "
    with pytest.raises(ValueError, match="Invalid bounded outline result"):
        OutlineResult(geometry=geometry, bbox=(0, 0, 1, 1))


def fixture_layer_permissions(
    selection: CatalogSelection, action: WorkerAction
) -> list[dict[str, str]]:
    """Build the item and asset permissions for direct workers reading the fixture layer.

    Args:
        selection: The test catalog's admitted feature source.
        action: The operation the test caller permits on this source.

    Returns:
        The dataset and file permissions a supervisor would pass to its native worker.
    """
    item = {
        "collection": selection.collection_id,
        "item": selection.item_id,
        "action": action,
    }
    return [item, {**item, "asset": selection.assetKey}]


@pytest.fixture
def outline_case(
    tmp_path: Path,
) -> Iterator[tuple[CatalogSelection, dict[str, Any], str]]:
    """Serve one catalog and its original polygons for a single test.

    Args:
        tmp_path: Mount for the fixture GeoPackage.

    Yields:
        Authorized selection, expected outline and HTTP catalog URL.
    """
    with serve_outline_case(tmp_path) as case:
        yield case


@contextmanager
def serve_outline_case(
    tmp_path: Path,
) -> Iterator[tuple[CatalogSelection, dict[str, Any], str]]:
    """Keep the HTTP catalog and real polygon source alive for their consumer.

    Args:
        tmp_path: Mount for the fixture GeoPackage.

    Yields:
        Authorized selection, expected outline and HTTP catalog URL.
    """
    path = tmp_path / "polygons.gpkg"
    geometries = [
        mapping(
            Polygon(
                [(0, 0), (4, 0), (4, 4), (0, 4), (0, 0)],
                [[(1, 1), (1, 2), (2, 2), (2, 1), (1, 1)]],
            )
        ),
        mapping(box(10, 0, 14, 4)),
    ]
    with fiona.open(
        path,
        "w",
        driver="GPKG",
        layer="polygons",
        crs="EPSG:4326",
        schema={"geometry": "Polygon", "properties": {"selected": "int64"}},
    ) as dataset:
        for index, geometry in enumerate(geometries, 1):
            dataset.write({"geometry": geometry, "properties": {"selected": index}})
    item = build_stac_items(tmp_path, path)[0]
    asyncio.run(CatalogCopyFiles(tmp_path).finalize(item))

    class CatalogHandler(BaseHTTPRequestHandler):
        """Serve only the exact fixture Item URL."""

        def do_GET(self) -> None:
            """Return authoritative JSON or a not-found response."""
            if self.path != f'/collections/{item["collection"]}/items/{item["id"]}':
                self.send_error(404)
                return
            body = json.dumps(item).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:
            """Keep fixture request logs out of test output."""

    server = ThreadingHTTPServer(("127.0.0.1", 0), CatalogHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}"

    async def select() -> tuple[CatalogSelection, dict[str, Any]]:
        """Authorize using the real source resolver and HTTP Catalog adapter."""
        async with httpx2.AsyncClient() as client:
            resolved = await resolve_selection(
                StacVectorCatalog(client, url),
                MountedVectorResolver(tmp_path),
                CatalogVectorFilterRequest(
                    collectionId=item["collection"],
                    itemId=item["id"],
                    filter=VectorFilter(
                        rules=[{"field": "selected", "operator": "eq", "value": 1}]
                    ),
                ),
            )
            return resolved.selection, build_outline(resolved)

    try:
        selection, expected = asyncio.run(select())
        yield selection, expected, url
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize(
    "case", ["valid", "offline", "wrong-layer", "locations", "missing-download"]
)
def test_registered_native_outline_preserves_algorithm_result(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
    case: str,
) -> None:
    """Run the real registered operation/runner against HTTP Catalog and Fiona.

    Only deployment endpoints are injected into the child; the submitted input
    remains the exact production path-free contract.

    Args:
        outline_case: Real source, authorized descriptor and algorithm output.
        tmp_path: Source mount supplied to the native child.
        case: Original or mirrored outline, conflicting identity, locations or missing grant.
    """
    selection, expected, url = outline_case
    descriptor = selection.model_dump(mode="json", by_alias=True)
    inputs = OutlineInput(selection=selection, locationsOnly=case == "locations")
    uses = [
        use.model_dump(exclude_none=True)
        for use in vector_catalog_inputs("vector.outline.v1", inputs)
    ]
    expected_uses = fixture_layer_permissions(selection, "view")
    if case != "locations":
        expected_uses += fixture_layer_permissions(selection, "downloads")
    assert uses == expected_uses
    if case == "missing-download":
        uses = fixture_layer_permissions(selection, "view")
    if case == "wrong-layer":
        descriptor["layerName"] = "other"
    local = tmp_path / "mirror"
    if case == "offline":
        item = httpx2.get(
            f"{url}/collections/{selection.collection_id}/items/{selection.item_id}"
        ).json()
        asset = item["assets"][selection.assetKey]
        version = LocalDataset.from_asset(tmp_path, asset, asset["href"])
        destination = version.directory(local)
        destination.mkdir(parents=True)
        version.source.rename(destination / version.source.name)
    command = (
        "from pathlib import Path; "
        "from eolab_app.vector import outline_operation as op; "
        f"op.CATALOG_URL={url!r}; op.SCAN_MOUNT=Path({str(tmp_path)!r}); "
        f"op.LOCAL_DATA_MOUNT=Path({str(local)!r}); "
        "from job_service.runner import main; main()"
    )
    result = subprocess.run(
        [sys.executable, "-c", command],
        cwd=Path(__file__).parents[1] / "services/jobs",
        input=json.dumps(
            {
                "operation": "vector.outline.v1",
                "catalogInputs": uses,
                "inputs": {
                    "selection": descriptor,
                    "locationsOnly": inputs.locationsOnly,
                },
            }
        ).encode(),
        capture_output=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr.decode()
    reply = json.loads(result.stdout)
    if case in {"wrong-layer", "missing-download"}:
        assert reply == {"ok": False}
    elif case == "locations":
        assert reply["ok"] and reply["value"]["bbox"] == [0, 0, 4, 4]
        (marker,) = reply["value"]["geometry"]["features"]
        assert marker["geometry"]["type"] == "Point"
        assert shape(expected["geometry"]["features"][0]["geometry"]).covers(
            shape(marker["geometry"])
        )
    else:
        assert reply == {
            "ok": True,
            "value": json.loads(json.dumps(expected)),
        }, result.stderr.decode()
        assert reply["value"]["bbox"] == [0, 0, 4, 4]
        assert (
            len(reply["value"]["geometry"]["features"][0]["geometry"]["coordinates"])
            == 2
        )


def test_operation_accepts_no_paths_or_geometry(outline_case: tuple) -> None:
    """Reject caller-supplied source locations and complete geometry snapshots."""
    selection, _, _ = outline_case
    for extra in ({"path": "/etc/passwd"}, {"url": "http://private"}, {"geometry": {}}):
        with pytest.raises(ValueError):
            OutlineInput(selection=selection, **extra)


@pytest.mark.parametrize("lost_submit", [False, True])
def test_adapter_result_and_uncertain_submission_cleanup(
    outline_case: tuple, lost_submit: bool
) -> None:
    """Recover the same admitted job after a lost submission response, then cancel."""
    selection, expected, _ = outline_case
    job_id = str(uuid4())
    calls = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Model real Jobs wire semantics and record cleanup actions."""
        calls.append(request)
        assert request.url.host == "jobs"
        assert request.headers["authorization"] == "Bearer server-secret"
        if request.method == "POST" and request.url.path == "/api/jobs":
            if lost_submit and len(calls) == 1:
                raise httpx2.ReadError("lost reply", request=request)
            return httpx2.Response(202, json={"jobId": job_id, "status": "queued"})
        if request.url.path.endswith("/cancel"):
            return httpx2.Response(200, json={"jobId": job_id, "status": "cancelled"})
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.url.path.endswith("/result"):
            return httpx2.Response(200, json={"jobId": job_id, "value": expected})
        return httpx2.Response(200, json={"jobId": job_id, "status": "succeeded"})

    async def scenario() -> None:
        """Exercise adapter lifecycle without substituting its logic."""
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(respond)
        ) as client:
            adapter = OutlineJobs(JobsClient(client, "server-secret"))
            if lost_submit:
                with pytest.raises(VectorConflictError):
                    await adapter(selection)
            else:
                assert await adapter(selection) == json.loads(json.dumps(expected))

    asyncio.run(scenario())
    assert calls[-1].method == "DELETE"
    submits = [r for r in calls if r.url.path == "/api/jobs"]
    assert len(submits) == (2 if lost_submit else 1)
    assert len({r.headers["idempotency-key"] for r in submits}) == 1


def test_disconnect_cancels_admitted_job(outline_case: tuple) -> None:
    """A cancellation during submission waits for identity and cancels that job."""
    selection, _, _ = outline_case

    async def scenario() -> None:
        """Keep submission in flight while the caller disconnects."""
        admitted, release = asyncio.Event(), asyncio.Event()
        job_id = str(uuid4())
        cancelled = []

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Delay the admitted response until the disconnect is observed."""
            if request.url.path == "/api/jobs":
                admitted.set()
                await release.wait()
                return httpx2.Response(202, json={"jobId": job_id, "status": "running"})
            if request.url.path.endswith("/cancel"):
                cancelled.append(request.url.path)
                return httpx2.Response(
                    200, json={"jobId": job_id, "status": "cancelled"}
                )
            return httpx2.Response(204)

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(respond)
        ) as client:
            task = asyncio.create_task(
                OutlineJobs(JobsClient(client, "secret"))(selection)
            )
            await admitted.wait()
            task.cancel()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert cancelled == [f"/api/jobs/{job_id}/cancel"]

    asyncio.run(scenario())


def test_explicit_configuration(
    monkeypatch: pytest.MonkeyPatch,
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Require a private Jobs credential even without an execution-mode switch.

    Args:
        monkeypatch: Isolates credential mutations.
        configured_environment: Complete application settings fixture.
        version_file_path: Valid application version file.
    """
    monkeypatch.delenv("JOBS_TOKEN", raising=False)
    with pytest.raises(ValueError, match="JOBS_TOKEN"):
        load_settings(version_file_path)
    for invalid in ("", "a" * 31, "a" * 257, "a" * 32 + " ", "a" * 32 + "/"):
        monkeypatch.setenv("JOBS_TOKEN", invalid)
        with pytest.raises(ValueError, match="JOBS_TOKEN"):
            load_settings(version_file_path)
    token = "test-outline-" + "a" * 40
    monkeypatch.setenv("JOBS_TOKEN", token)
    settings = load_settings(version_file_path)
    assert settings.jobs_token == token
    assert token not in repr(settings)
    assert token not in json.dumps(settings.as_public_dict())


@pytest.mark.parametrize("outcome", ["success", "offline", "unauthorized"])
def test_application_routes_outlines_only_through_jobs(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    configured_environment: None,
    version_file_path: Path,
    outcome: str,
) -> None:
    """Keep default outline composition on Jobs without local execution.

    Args:
        outline_case: Real source, authorized selection and expected outline.
        tmp_path: Mounted fixture root.
        monkeypatch: Sets deployment configuration and guards local execution.
        configured_environment: Complete app settings including private token.
        version_file_path: Application version file.
        outcome: Successful reply, outage, or rejected credential.
    """
    selection, expected, catalog_url = outline_case
    monkeypatch.setenv("CATALOG_INTERNAL_URL", catalog_url)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    calls: list[httpx2.Request] = []
    job_id = str(uuid4())

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Substitute only remote Jobs HTTP, preserving the application's routing.

        Args:
            request: Authenticated lifecycle request from the actual Jobs client.

        Returns:
            Lifecycle response or an unavailable-service response.
        """
        calls.append(request)
        assert request.headers["Authorization"] == "Bearer test-outline-" + "a" * 40
        if outcome in {"offline", "unauthorized"}:
            return httpx2.Response(503 if outcome == "offline" else 401)
        if request.url.path.endswith("/result"):
            return httpx2.Response(200, json={"jobId": job_id, "value": expected})
        if request.method == "DELETE":
            return httpx2.Response(204)
        return httpx2.Response(202, json={"jobId": job_id, "status": "succeeded"})

    async def forbidden_local(*args: Any, **kwargs: Any) -> None:
        """Fail if outline routing attempts local bounded-process execution.

        Args:
            args: Unexpected positional process arguments.
            kwargs: Unexpected keyword process arguments.

        Raises:
            AssertionError: Always; local outlines have been removed.
        """
        raise AssertionError("Outline requested a local process")

    app = create_app(version_file_path, jobs_transport=httpx2.MockTransport(respond))
    with TestClient(app) as client:
        with monkeypatch.context() as guard:
            guard.setattr(
                "eolab_app.execution.bounded_process.run_bounded_process", forbidden_local
            )
            response = client.post(
                "/api/vector-sampling/outline",
                json=selection.model_dump(mode="json", by_alias=True),
            )
        assert calls, "The application's outline route did not call Jobs"
        submitted = json.loads(calls[0].content)
        assert submitted["operation"] == "vector.outline.v1"
        assert submitted["inputs"]["selection"] == selection.model_dump(
            mode="json", by_alias=True
        )
        if outcome == "success":
            assert response.status_code == 200, response.text
            assert response.json() == json.loads(json.dumps(expected))
        else:
            assert response.status_code == 409, response.text


def test_remote_outlines_do_not_gate_selection(
    outline_case: tuple, tmp_path: Path
) -> None:
    """Outline completion is not a prerequisite for selecting an analysis area."""
    selection, expected, url = outline_case

    async def scenario() -> None:
        """Hold remote work, select locally, then model optional service failure."""
        started = 0
        ready, release = asyncio.Event(), asyncio.Event()

        async def remote(
            selection: CatalogSelection, upload_owner: str | None
        ) -> dict[str, Any]:
            """Hold three independent Jobs submissions until local selection ends.

            Args:
                selection: Authorized catalog selection submitted for display.
                upload_owner: Absent for the catalog fixture.

            Returns:
                No result; the simulated Jobs outage raises VectorConflictError.
            """
            nonlocal started
            started += 1
            if started == 3:
                ready.set()
            await release.wait()
            raise VectorConflictError("Jobs offline")

        async with httpx2.AsyncClient() as client:
            async def measure(
                candidate: CatalogSelection, upload_owner: str | None
            ) -> dict[str, Any]:
                """Return measurements independently of pending outline results.

                Args:
                    candidate: Authorized descriptor to measure.
                    upload_owner: Unused browser identity for this catalog selection.

                Returns:
                    Fixture feature count and bounds.
                """
                assert candidate == selection
                return {"matched": 1, "bbox": tuple(expected["bbox"])}

            service = VectorSamplingService(
                StacVectorCatalog(client, url), MountedVectorResolver(tmp_path), remote,
                selection_executor=measure,
            )
            requests = [
                asyncio.create_task(service.outline(selection)) for _ in range(3)
            ]
            try:
                await asyncio.wait_for(ready.wait(), 5)
                result = await service.select(
                    CatalogVectorFilterRequest(
                        collectionId=selection.collection_id,
                        itemId=selection.item_id,
                        filter=selection.filter,
                    )
                )
                assert result["matched"] == 1
                assert result["bbox"] == tuple(expected["bbox"])
            finally:
                release.set()
                results = await asyncio.gather(*requests, return_exceptions=True)
            assert all(isinstance(result, VectorConflictError) for result in results)

    asyncio.run(scenario())

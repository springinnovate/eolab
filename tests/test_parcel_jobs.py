"""Exercise parcel requests across Catalog, HTTP, Jobs and native runner boundaries."""

import asyncio
from collections.abc import Iterator
import json
from pathlib import Path
import subprocess
import sys
from typing import Any
from uuid import uuid4

from fastapi import HTTPException, Response
from fastapi.testclient import TestClient
import httpx2
import pytest
from starlette.requests import Request

from eolab_app.attribute_filter import VectorFilter
from eolab_app.catalog_selection import CatalogSelection
from eolab_app.main import create_app
from eolab_app.routes.vector_sampling import create_vector_sampling_router
from eolab_app.vector.catalog import StacVectorCatalog
from eolab_app.vector.parcel_jobs import ParcelJobs
from eolab_app.vector.errors import VectorConflictError
from eolab_app.vector.parcel_models import (
    ParcelId,
    ParcelIdRequest,
    ParcelLookupRequest,
    ParcelRowsRequest,
)
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector.sources import MountedVectorResolver
from eolab_jobs.client import JobsClient

from test_outline_jobs import fixture_layer_permissions, outline_case
from vector_jobs_support import VectorJobsApp, open_vector_jobs_app

TOKEN = "test-outline-" + "a" * 40
VALIDATION = {"idField": "selected", "idType": "integer", "featureCount": 2}
PAGE = {
    "rows": [
        {"id": {"type": "integer", "value": "1"}, "properties": {"selected": "1"}}
    ],
    "offset": 0,
    "nextOffset": None,
}


@pytest.mark.parametrize(
    "operation, parcel_value",
    [
        ("parcel-id-validation", None),
        ("parcel-rows", None),
        ("parcel-lookup", "1"),
        ("parcel-lookup", "9"),
    ],
)
@pytest.mark.parametrize("wrong_layer", [False, True])
def test_registered_parcel_reader_uses_original_catalog_source(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
    operation: str,
    parcel_value: str | None,
    wrong_layer: bool,
) -> None:
    """Read real polygon attributes through the registered isolated native runner.

    Args:
        outline_case: HTTP Catalog and two original GeoPackage polygons.
        tmp_path: Source mount supplied as deployment configuration.
        operation: Full ID validation, selected page or original typed ID lookup.
        parcel_value: Existing or absent integer lookup value, or None for other reads.
        wrong_layer: Substitute the descriptor's native layer to prove reauthorization.
    """
    selection, _, catalog_url = outline_case
    if operation != "parcel-rows":
        selection = selection.model_copy(update={"filter": VectorFilter()})
    if wrong_layer:
        selection = selection.model_copy(update={"layerName": "other"})
    inputs = {
        "selection": selection.model_dump(mode="json", by_alias=True),
        "idField": "selected",
    }
    if operation == "parcel-rows":
        inputs.update(fields=["selected"], offset=0, limit=1)
    elif operation == "parcel-lookup":
        inputs["parcelId"] = {"type": "integer", "value": parcel_value}
    command = (
        "from pathlib import Path; from eolab_app.vector import parcel_operation as op; "
        f"op.CATALOG_URL={catalog_url!r}; op.SCAN_MOUNT=Path({str(tmp_path)!r}); "
        "from job_service.runner import main; main()"
    )
    result = subprocess.run(
        [sys.executable, "-c", command],
        cwd=Path(__file__).parents[1] / "services/jobs",
        input=json.dumps(
            {
                "operation": f"vector.{operation}.v1",
                "inputs": inputs,
                "catalogInputs": fixture_layer_permissions(
                    selection,
                    "analyze",
                ),
            }
        ).encode(),
        capture_output=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr.decode()
    reply = json.loads(result.stdout)
    assert reply["ok"], result.stderr.decode()
    if wrong_layer:
        assert "identity changed" in reply["value"]["error"]
    else:
        key, expected = {
            "parcel-id-validation": ("validation", VALIDATION),
            "parcel-rows": ("page", PAGE),
            "parcel-lookup": ("found", parcel_value == "1"),
        }[operation]
        assert reply["value"][key] == expected
        assert reply["value"]["error"] is None
    assert str(tmp_path) not in result.stdout.decode()


@pytest.fixture(scope="module")
def parcel_route(request: pytest.FixtureRequest) -> str:
    """Group each endpoint's cases without changing individual pytest IDs.

    Args:
        request: Indirectly parametrized parcel endpoint.

    Returns:
        The selected parcel route suffix.
    """
    return request.param


@pytest.fixture(scope="module")
def parcel_app(
    parcel_route: str,
    app_defaults: tuple[Path, dict[str, str]],
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[VectorJobsApp]:
    """Run a single composed parcel endpoint across its Jobs outcomes.

    Args:
        parcel_route: Full validation or selected row route.
        app_defaults: Version file and deployment settings.
        tmp_path_factory: Supplies a separate mount for each route.

    Yields:
        Parcel endpoint with the fixture catalog and Jobs transport.
    """
    mount = tmp_path_factory.mktemp("parcel")
    with open_vector_jobs_app(f"parcels/{parcel_route}", app_defaults, mount) as app:
        yield app


@pytest.mark.parametrize("parcel_route", ["validate-id", "rows"], indirect=True)
@pytest.mark.parametrize(
    "outcome", ["success", "invalid", "full", "unauthorized", "timed_out", "malformed"]
)
def test_parcel_routes_use_composed_jobs_without_rendering(
    parcel_app: VectorJobsApp, parcel_route: str, outcome: str
) -> None:
    """Keep actual HTTP parcel identities and errors independent of GeoServer.

    Args:
        parcel_app: Composed endpoint for this route's outcomes.
        parcel_route: Full validation or selected row route.
        outcome: Native result or controlled Jobs lifecycle failure.
    """
    selection = parcel_app.selection
    key, expected = (
        ("validation", VALIDATION) if parcel_route == "validate-id" else ("page", PAGE)
    )
    value = {key: expected}
    if outcome == "invalid":
        value = {"error": "Parcel IDs must be unique across the entire original layer"}
    elif outcome == "malformed":
        value = {key: {"unexpected": True}}

    payload = {
        "collectionId": selection.collection_id,
        "itemId": selection.item_id,
        "idField": "selected",
    }
    if parcel_route == "rows":
        payload.update(
            filter=selection.filter.model_dump(mode="json"),
            fields=["selected"],
            limit=1,
        )
    response, calls = parcel_app.post(payload, outcome, value)
    submitted = json.loads(calls[0].content)
    assert submitted["operation"] == (
        "vector.parcel-id-validation.v1"
        if parcel_route == "validate-id"
        else "vector.parcel-rows.v1"
    )
    assert submitted["executionTimeoutSeconds"] == 15
    assert submitted["queueTimeoutSeconds"] == 30
    assert submitted["inputs"]["selection"]["filter"] == (
        VectorFilter().model_dump(mode="json")
        if parcel_route == "validate-id"
        else selection.filter.model_dump(mode="json")
    )
    assert response.headers["cache-control"] == "private, no-store"
    assert TOKEN not in response.text and str(parcel_app.mount) not in response.text
    if outcome == "success":
        assert response.status_code == 200, response.text
        source = submitted["inputs"]["selection"]
        assert response.json() == {**expected, "selection": source}
        assert calls[-1].method == "DELETE"
    else:
        assert response.status_code == 409, response.text
        message = {
            "invalid": "unique",
            "full": "busy",
            "unauthorized": "unavailable",
            "timed_out": "time budget",
            "malformed": "unavailable",
        }[outcome]
        assert message in response.text


@pytest.fixture(scope="module")
def invalid_parcel_browser(
    parcel_route: str,
    app_defaults: tuple[Path, dict[str, str]],
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[TestClient]:
    """Open a separate client for each parcel route's invalid input table.

    Args:
        parcel_route: Identifies the route under test.
        app_defaults: Version file and deployment settings.
        tmp_path_factory: Supplies a private upload directory per route.

    Yields:
        Browser connected to the application's ordinary validation boundary.
    """
    version, environment = app_defaults
    with pytest.MonkeyPatch.context() as patch:
        for name, setting in environment.items():
            patch.setenv(name, setting)
        uploads = tmp_path_factory.mktemp(f"parcel-{parcel_route}")
        patch.setenv("VECTOR_UPLOAD_DATA_PATH", str(uploads))
        app = create_app(version)
    with TestClient(app) as browser:
        yield browser


@pytest.mark.parametrize("parcel_route", ["validate-id", "rows"], indirect=True)
@pytest.mark.parametrize(
    "extra", [{"path": "/private"}, {"uploadId": str(uuid4())}, {"kind": "runArtifact"}]
)
def test_parcel_public_boundary_rejects_private_sources_and_paths(
    invalid_parcel_browser: TestClient, parcel_route: str, extra: dict[str, str]
) -> None:
    """Reject source substitutions before any Catalog or Jobs read.

    Args:
        invalid_parcel_browser: Composed app for this route's invalid requests.
        parcel_route: Public parcel request endpoint.
        extra: Unsupported private-source or filesystem argument.
    """
    payload = {
        "collectionId": "eolab-mounted-vectors",
        "itemId": "item",
        "idField": "id",
        **extra,
    }
    if parcel_route == "rows":
        payload["filter"] = {"rules": []}
    invalid_parcel_browser.cookies.clear()
    response = invalid_parcel_browser.post(
        f"/api/vector-sampling/parcels/{parcel_route}", json=payload
    )
    assert response.status_code == 422
    assert any(error["loc"][-1] in extra for error in response.json()["detail"])


@pytest.mark.parametrize("route", ["validate-id", "rows"])
def test_parcel_disconnect_cancels_its_admitted_job(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
    route: str,
) -> None:
    """Recover admission, request cancellation and delete a terminal result.

    Args:
        outline_case: Real HTTP Catalog and accepted source.
        tmp_path: Mounted source directory.
        route: Public validation or row endpoint.
    """
    selection, _, catalog_url = outline_case

    async def scenario() -> None:
        """Disconnect during admission and verify cancel, terminal polling and deletion."""
        admitted, disconnected, release = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        job_id = str(uuid4())
        calls: list[tuple[str, str]] = []

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Hold admission until disconnect, then report terminal cancellation.

            Args:
                request: Jobs lifecycle request.

            Returns:
                The accepted job, terminal cancellation or deletion acknowledgement.
            """
            calls.append((request.method, request.url.path))
            if request.url.path == "/api/jobs":
                admitted.set()
                await release.wait()
                return httpx2.Response(202, json={"jobId": job_id, "status": "running"})
            if request.method == "DELETE":
                return httpx2.Response(204)
            return httpx2.Response(200, json={"jobId": job_id, "status": "cancelled"})

        async def receive() -> dict[str, str]:
            """Wait for the simulated browser disconnect and return its ASGI event."""
            await disconnected.wait()
            return {"type": "http.disconnect"}

        async with (
            httpx2.AsyncClient() as catalog_http,
            httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as job_http,
        ):
            service = VectorSamplingService(
                StacVectorCatalog(catalog_http, catalog_url),
                MountedVectorResolver(tmp_path),
                parcel_executor=ParcelJobs(JobsClient(job_http, TOKEN)),
            )
            router = create_vector_sampling_router(service)
            endpoint = next(
                item.endpoint
                for item in router.routes
                if item.path.endswith("/" + route)
            )
            values = {
                "collectionId": selection.collection_id,
                "itemId": selection.item_id,
                "idField": "selected",
            }
            payload = (
                ParcelIdRequest(**values)
                if route == "validate-id"
                else ParcelRowsRequest(**values, filter=selection.filter)
            )
            http_request = Request({"type": "http"}, receive)
            call = endpoint(payload, http_request, Response()) if route == "rows" else endpoint(payload, http_request)
            task = asyncio.create_task(call)
            await asyncio.wait_for(admitted.wait(), 5)
            disconnected.set()
            release.set()
            with pytest.raises(HTTPException) as failure:
                await asyncio.wait_for(task, 5)
            assert failure.value.status_code == 499
        assert ("POST", f"/api/jobs/{job_id}/cancel") in calls
        assert calls[-1] == ("DELETE", f"/api/jobs/{job_id}")

    asyncio.run(scenario())


@pytest.mark.parametrize("outcome", ["found", "absent", "invalid", "malformed"])
def test_lookup_service_preserves_typed_ids_and_whole_source_through_jobs(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
    outcome: str,
) -> None:
    """Bind lookup results to original Catalog identity and retain existing Jobs cleanup.

    Args:
        outline_case: Real Catalog with an ordinarily filtered original source.
        tmp_path: Mounted source directory.
        outcome: Successful membership, absence or invalid native result.
    """
    selection, _, catalog_url = outline_case

    async def scenario() -> None:
        """Exercise the composed service, authenticated Jobs client and result boundary."""
        job_id = str(uuid4())
        calls: list[httpx2.Request] = []
        parcel_id = ParcelId(type="integer", value="9223372036854775807")

        def respond(request: httpx2.Request) -> httpx2.Response:
            """Return controlled native results while recording actual Jobs requests.

            Args:
                request: Authenticated Jobs lifecycle request.

            Returns:
                Admission, native result or deletion acknowledgement.
            """
            calls.append(request)
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            if request.method == "DELETE":
                return httpx2.Response(204)
            if request.url.path.endswith("/result"):
                value = {
                    "found": {"found": True},
                    "absent": {"found": False},
                    "invalid": {"error": "The exact parcel source layer is missing"},
                    "malformed": {"found": "false"},
                }[outcome]
                return httpx2.Response(200, json={"jobId": job_id, "value": value})
            return httpx2.Response(202, json={"jobId": job_id, "status": "succeeded"})

        async with (
            httpx2.AsyncClient() as catalog_http,
            httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as job_http,
        ):
            service = VectorSamplingService(
                StacVectorCatalog(catalog_http, catalog_url),
                MountedVectorResolver(tmp_path),
                parcel_executor=ParcelJobs(JobsClient(job_http, TOKEN)),
            )
            payload = ParcelLookupRequest(
                collectionId=selection.collection_id,
                itemId=selection.item_id,
                idField="selected",
                parcelId=parcel_id,
            )
            if outcome in {"invalid", "malformed"}:
                with pytest.raises(VectorConflictError):
                    await service.lookup_parcel(payload)
            else:
                result = await service.lookup_parcel(payload)
                assert result.found is (outcome == "found")
                assert result.selection == selection.model_copy(
                    update={"filter": VectorFilter()}
                )
        submitted = json.loads(calls[0].content)
        assert submitted["operation"] == "vector.parcel-lookup.v1"
        assert submitted["executionTimeoutSeconds"] == 15
        assert submitted["queueTimeoutSeconds"] == 30
        assert submitted["inputs"]["parcelId"] == parcel_id.model_dump()
        assert submitted["inputs"]["selection"]["filter"] == VectorFilter().model_dump(
            mode="json"
        )
        assert str(tmp_path) not in calls[0].content.decode()
        assert calls[-1].method == "DELETE"

    asyncio.run(scenario())


def test_lookup_cancellation_cleans_up_admitted_job(
    outline_case: tuple[CatalogSelection, dict[str, Any], str],
    tmp_path: Path,
) -> None:
    """Cancel an abandoned original-ID lookup through ordinary Jobs cleanup.

    Args:
        outline_case: Real HTTP Catalog and accepted source.
        tmp_path: Mounted source directory.
    """
    selection, _, catalog_url = outline_case

    async def scenario() -> None:
        """Cancel during admission, then verify cancellation and terminal deletion."""
        admitted, release = asyncio.Event(), asyncio.Event()
        job_id = str(uuid4())
        calls: list[tuple[str, str]] = []

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Hold admission until cancellation and acknowledge terminal cleanup.

            Args:
                request: Authenticated Jobs lifecycle request.

            Returns:
                Admission, cancellation or deletion acknowledgement.
            """
            calls.append((request.method, request.url.path))
            if request.url.path == "/api/jobs":
                admitted.set()
                await release.wait()
                return httpx2.Response(202, json={"jobId": job_id, "status": "running"})
            if request.method == "DELETE":
                return httpx2.Response(204)
            return httpx2.Response(200, json={"jobId": job_id, "status": "cancelled"})

        async with (
            httpx2.AsyncClient() as catalog_http,
            httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as job_http,
        ):
            service = VectorSamplingService(
                StacVectorCatalog(catalog_http, catalog_url),
                MountedVectorResolver(tmp_path),
                parcel_executor=ParcelJobs(JobsClient(job_http, TOKEN)),
            )
            task = asyncio.create_task(
                service.lookup_parcel(
                    ParcelLookupRequest(
                        collectionId=selection.collection_id,
                        itemId=selection.item_id,
                        idField="selected",
                        parcelId=ParcelId(type="integer", value="1"),
                    )
                )
            )
            await asyncio.wait_for(admitted.wait(), 5)
            task.cancel()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 5)
        assert ("POST", f"/api/jobs/{job_id}/cancel") in calls
        assert calls[-1] == ("DELETE", f"/api/jobs/{job_id}")

    asyncio.run(scenario())

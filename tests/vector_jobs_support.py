"""Compose vector routes once per table while isolating each Jobs exchange."""

from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from unittest.mock import Mock
from uuid import uuid4

from fastapi.testclient import TestClient
import httpx2
import pytest

from eolab_app.catalog.folder_access import FolderRule, RULES_KEY
from eolab_app.catalog_keys import SESSION_COOKIE
from eolab_app.catalog_selection import CatalogSelection
from eolab_app.main import create_app

from test_outline_jobs import serve_outline_case


@dataclass(frozen=True)
class VectorJobsApp:
    """A live vector endpoint and its independently controlled Jobs transport."""

    browser: TestClient
    jobs: Mock
    route: str
    selection: CatalogSelection
    mount: Path
    guarded: bool

    def post(
        self, payload: dict[str, Any], outcome: str, value: dict[str, Any]
    ) -> tuple[httpx2.Response, list[httpx2.Request]]:
        """Submit one isolated browser request and capture its Jobs traffic.

        Args:
            payload: Public vector request body.
            outcome: Simulated admission, execution or result outcome.
            value: Operation-specific value returned by the Jobs result endpoint.

        Returns:
            Browser response and this request's authenticated Jobs calls.
        """
        job_id = str(uuid4())

        def respond(request: httpx2.Request) -> httpx2.Response:
            """Serve this job's admission, result and cleanup requests.

            Args:
                request: Outgoing application request to Jobs.

            Returns:
                The configured Jobs response for this lifecycle step.
            """
            assert request.url.host == "jobs"
            assert request.headers["authorization"] == "Bearer test-outline-" + "a" * 40
            if request.method == "GET":
                assert request.url.path in {
                    f"/api/jobs/{job_id}",
                    f"/api/jobs/{job_id}/result",
                }
            if outcome in {"full", "unauthorized"}:
                return httpx2.Response(503 if outcome == "full" else 401)
            if request.method == "DELETE":
                assert request.url.path == f"/api/jobs/{job_id}"
                return httpx2.Response(204)
            if outcome == "restart" and request.method == "GET":
                return httpx2.Response(404)
            if request.url.path.endswith("/result"):
                return httpx2.Response(200, json={"jobId": job_id, "value": value})
            status = (
                outcome
                if outcome in {"expired", "timed_out", "failed"}
                else "succeeded"
            )
            return httpx2.Response(202, json={"jobId": job_id, "status": status})

        self.jobs.reset_mock()
        self.jobs.side_effect = respond
        self.browser.cookies.clear()
        if self.guarded:
            self.browser.cookies.set(SESSION_COOKIE, "holder")
        response = self.browser.post(f"/api/vector-sampling/{self.route}", json=payload)
        return response, [call.args[0] for call in self.jobs.call_args_list]


@contextmanager
def open_vector_jobs_app(
    route: str,
    app_defaults: tuple[Path, dict[str, str]],
    mount: Path,
    *,
    guarded: bool = False,
) -> Iterator[VectorJobsApp]:
    """Keep the catalog, mounted source and composed app open for one outcome table.

    Args:
        route: Endpoint relative to the vector sampling router.
        app_defaults: Version file and deployment settings.
        mount: Dedicated directory for this table's data.
        guarded: Require membership of the basins group for this catalog item.

    Yields:
        The running endpoint with a controllable Jobs response.
    """
    version, environment = app_defaults
    jobs = Mock()

    def reject_rendering(request: httpx2.Request) -> httpx2.Response:
        """Fail any attempt to contact GeoServer for an original vector read.

        Args:
            request: Unexpected rendering request.

        Raises:
            AssertionError: Always, because these routes need no rendering.
        """
        raise AssertionError(f"Vector request contacted rendering: {request.url}")

    with serve_outline_case(mount) as (selection, _, catalog_url):
        catalog_transport = None
        if guarded:
            item = httpx2.get(
                f"{catalog_url}/collections/{selection.collection_id}/items/{selection.item_id}"
            ).json()
            item["properties"][RULES_KEY] = [
                FolderRule(groups=("basins",)).model_dump()
            ]
            catalog_transport = httpx2.MockTransport(
                lambda _: httpx2.Response(200, json=item)
            )
        with pytest.MonkeyPatch.context() as patch:
            for name, setting in environment.items():
                patch.setenv(name, setting)
            patch.setenv("VECTOR_UPLOAD_DATA_PATH", str(mount / "vector-uploads"))
            patch.setenv("CATALOG_INTERNAL_URL", catalog_url)
            patch.setenv("SCAN_MOUNT_PATH", str(mount))
            app = create_app(
                version,
                jobs_transport=httpx2.MockTransport(jobs),
                catalog_transport=catalog_transport,
                geoserver_transport=httpx2.MockTransport(reject_rendering),
            )
        with TestClient(app) as browser:
            yield VectorJobsApp(browser, jobs, route, selection, mount, guarded)

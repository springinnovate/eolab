"""Verify operation-neutral HTTP artifact delivery through its service boundary."""

import hashlib
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from eolab_app.processing.models import ArtifactDownload
from eolab_app.routes.processing import COOKIE, create_processing_router


@pytest.mark.parametrize(
    "rejection", ["missing-header", "foreign-origin", "cross-site", "oversized"]
)
def test_model_name_patch_enforces_mutation_boundaries(rejection: str) -> None:
    """Reject unsafe or oversized rename requests before they reach the job service.

    Args:
        rejection: Same-origin, required-header or body-size rule to exercise.
    """

    class UncalledRenameService:
        """Fail if an invalid HTTP mutation reaches application state."""

        async def rename_model_run(self, *args: Any) -> dict[str, Any]:
            """Reject an unexpected call from the route.

            Args:
                args: Arguments that must not cross this invalid request boundary.

            Raises:
                AssertionError: Always, because HTTP must reject this request first.
            """
            raise AssertionError("Invalid rename reached the service")

    app = FastAPI()
    app.include_router(create_processing_router(UncalledRenameService()))
    headers = {"X-EOLab-Processing": "1"}
    body = {"label": "Edited name"}
    if rejection == "missing-header":
        headers.clear()
    elif rejection == "foreign-origin":
        headers["Origin"] = "https://another.example"
    elif rejection == "cross-site":
        headers["Sec-Fetch-Site"] = "cross-site"
    else:
        body["label"] = "x" * (16 * 1024)
    with TestClient(app, base_url="https://testserver") as client:
        response = client.patch(
            f"/api/processing/jobs/{'a' * 32}/name", json=body, headers=headers
        )
    assert response.status_code == (413 if rejection == "oversized" else 403)


@pytest.mark.parametrize("suffix", ["result", "provenance", "artifacts/" + "b" * 32])
def test_job_result_delivery_uses_declared_file_type_and_releases_leases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, suffix: str,
) -> None:
    """Keep a retained download available to its owner across the old cookie expiry.

    Args:
        tmp_path: Isolated private artifact directory for actual HTTP file reads.
        monkeypatch: Advance the browser clock beyond the original cookie lifetime.
        suffix: Result, provenance or named artifact route.
    """
    contents = b"year,count\n2024,5\n"
    result_path = tmp_path / "result.bin"
    result_path.write_bytes(contents)
    released: list[str] = []
    token = "c" * 64

    class ReportDownloads:
        """Provide only the public download and transfer-lifetime capabilities."""

        async def download(
            self, owner: str, identifier: str, provenance: bool = False
        ) -> ArtifactDownload:
            """Return a validated report artifact from a test operation owner.

            Args:
                owner: Hashed HTTP session capability passed by the route.
                identifier: Requested opaque job identifier.
                provenance: Whether the provenance artifact was requested.

            Returns:
                Owned file descriptor with an explicit non-raster media type.
            """
            assert owner == hashlib.sha256(token.encode()).hexdigest()
            assert identifier == "a" * 32
            assert provenance == (suffix == "provenance")
            return ArtifactDownload(
                path=result_path,
                filename="summary.csv",
                size=len(contents),
                sha256=hashlib.sha256(contents).hexdigest(),
                lease_id="report-transfer",
                media_type="text/csv",
            )

        async def download_model_artifact(
            self, owner: str, identifier: str, artifact_id: str
        ) -> ArtifactDownload:
            """Return the named report to its owner.

            Args:
                owner: Hash of the requesting browser's Processing cookie.
                identifier: Requested run ID.
                artifact_id: Requested report ID.

            Returns:
                The report and its transfer lease.
            """
            assert artifact_id == "b" * 32
            return await self.download(owner, identifier)

        async def transfer_heartbeat(self, lease: str, release: bool = False) -> bool:
            """Record lease release at the public service boundary.

            Args:
                lease: Transfer capability returned with the artifact.
                release: Whether the HTTP response completed its transfer.

            Returns:
                True while the test transfer is available.
            """
            if release:
                released.append(lease)
            return True

    app = FastAPI()
    app.include_router(create_processing_router(ReportDownloads()))
    with TestClient(app, base_url="https://testserver") as client:
        url = f"/api/processing/jobs/{'a' * 32}/{suffix}"
        client.cookies.set(COOKIE, token, domain="testserver.local", path="/")
        original_expiry = int(time.time()) + 30
        next(iter(client.cookies.jar)).expires = original_expiry
        response = client.get(url)
        assert response.status_code == 200
        assert response.content == contents
        assert response.headers["content-type"].startswith("text/csv")
        assert 'filename="summary.csv"' in response.headers["content-disposition"]
        assert response.cookies.get(COOKIE) == token
        monkeypatch.setattr(time, "time", lambda: original_expiry + 1)
        partial = client.get(url, headers={"Range": "bytes=0-3"})
        assert partial.status_code == 206 and partial.content == contents[:4]
        assert partial.cookies.get(COOKIE) == token
        if suffix != "provenance":
            head = client.head(url)
            assert head.status_code == 200 and head.content == b""
            assert head.cookies.get(COOKIE) == token
    assert released == ["report-transfer"] * (2 if suffix == "provenance" else 3)

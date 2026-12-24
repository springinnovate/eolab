"""Shared app/worker concurrency and retention configuration for Processing."""

import asyncio
from pathlib import Path
from fastapi.testclient import TestClient
import pytest
import yaml

from eolab_app.main import create_app, run_processing_worker
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.clip_models import RasterClipLimits
from eolab_app.settings import load_processing_limits
from eolab_app.routes.processing import COOKIE

RETENTION_OVERRIDES = {
    "PROCESSING_RESULT_TTL_SECONDS": ("result_ttl_seconds", 3600),
    "PROCESSING_METADATA_TTL_SECONDS": ("metadata_ttl_seconds", 1209600),
}


@pytest.fixture(autouse=True)
def isolated_processing_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep developer deployment overrides out of configuration tests.

    Args:
        monkeypatch: Restores the original environment after each test.
    """
    for name in (
        *RETENTION_OVERRIDES, "EOLAB_WORKER_COUNT", "PROCESSING_WORKER_COUNT"
    ):
        monkeypatch.delenv(name, raising=False)


def test_processing_artifacts_cannot_overlap_local_copies(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
) -> None:
    """Reject a writable results directory inside the read-only input store.

    Args:
        configured_environment: Default application deployment settings.
        monkeypatch: Point both processes at the same unsafe configuration.
        tmp_path: Isolated roots for all test volumes.
        version_file_path: Build identifier required at application startup.
    """
    root = tmp_path / "local"
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path / "nas"))
    monkeypatch.setenv("SCAN_CHECK_FILE", ".eolab-check")
    monkeypatch.setenv("LOCAL_DATA_PATH", str(root))
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(root / "outputs"))
    with pytest.raises(ValueError, match="Processing storage must be separate"):
        create_app(version_file_path)
    with pytest.raises(ValueError, match="Processing storage must be separate"):
        asyncio.run(run_processing_worker())
    assert not root.exists()


def test_defaults_and_all_environment_overrides(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Check cache defaults and overrides for worker count and retention.

    Args:
        monkeypatch: Supplies explicit deployment settings.
    """
    defaults = load_processing_limits()
    assert defaults == RasterClipLimits()
    assert defaults.calculation_cache_capacity == 1_000
    assert RasterAggregateLimits.with_lifecycle(defaults).tile_cache_capacity == 10_000
    monkeypatch.setenv("PROCESSING_WORKER_COUNT", "7")
    assert load_processing_limits().worker_count == 7
    monkeypatch.setenv("EOLAB_WORKER_COUNT", "2")
    for name, (_, value) in RETENTION_OVERRIDES.items():
        monkeypatch.setenv(name, str(value))
    limits = load_processing_limits()
    assert limits.worker_count == 2
    for attribute, value in RETENTION_OVERRIDES.values():
        assert getattr(limits, attribute) == value


@pytest.mark.parametrize(
    "name,value",
    [
        ("EOLAB_WORKER_COUNT", "0"),
        ("EOLAB_WORKER_COUNT", "33"),
        ("EOLAB_WORKER_COUNT", "two"),
        ("PROCESSING_RESULT_TTL_SECONDS", "0"),
        ("PROCESSING_RESULT_TTL_SECONDS", "31536001"),
        ("PROCESSING_METADATA_TTL_SECONDS", "0"),
        ("PROCESSING_METADATA_TTL_SECONDS", ""),
        ("PROCESSING_METADATA_TTL_SECONDS", "31536001"),
    ],
)
def test_bad_budget_names_its_variable_before_app_starts(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    value: str,
) -> None:
    """Fail startup instead of silently using defaults or failing on first submit.

    Args:
        configured_environment: Otherwise valid app configuration.
        version_file_path: Existing version file.
        monkeypatch: Supplies an invalid Processing override.
        name: Environment variable under test.
        value: Invalid setting text.
    """
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError, match=name):
        create_app(version_file_path)


@pytest.mark.parametrize(
    "first_path,second_path",
    [
        ("/api/processing/models", "/api/processing/models"),
        ("/api/config", "/api/processing/models"),
        ("/api/processing/models", "/api/config"),
    ],
)
def test_processing_cookie_covers_saved_rasters_and_configured_metadata_retention(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    first_path: str,
    second_path: str,
) -> None:
    """Keep the same browser owner for a year even with shorter run retention.

    Args:
        configured_environment: Valid application environment values.
        version_file_path: The installed application version fixture.
        monkeypatch: Sets a fourteen-day metadata lifetime.
        first_path: Configuration or Processing route establishing the owner.
        second_path: Route expected to renew the same owner.
    """
    monkeypatch.setenv("PROCESSING_METADATA_TTL_SECONDS", "1209600")
    app = create_app(version_file_path)
    # Discovery uses installed recipes only; these requests do not start services.
    client = TestClient(app, base_url="https://testserver")
    try:
        first = client.get(first_path)
        assert first.status_code == 200, first.text
        token = client.cookies.get(COOKIE)
        assert token is not None
        second = client.get(second_path)
        assert second.status_code == 200, second.text
        assert client.cookies.get(COOKIE) == token
        for response in (first, second):
            cookie = next(
                header
                for header in response.headers.get_list("set-cookie")
                if header.startswith(f"{COOKIE}=")
            )
            assert "Max-Age=31536000" in cookie
            assert (
                "HttpOnly" in cookie and "Secure" in cookie and "SameSite=lax" in cookie
            )
    finally:
        client.close()


def test_compose_shares_each_budget_with_app_and_worker() -> None:
    """Share concurrency and retention defaults between app and worker services."""
    root = Path(__file__).parents[1]
    services = yaml.safe_load((root / "docker-compose.yml").read_text())["services"]
    example = (root / ".env.example").read_text()
    worker = dict(
        entry.split("=", 1) for entry in services["processing-worker"]["environment"]
    )
    app = dict(entry.split("=", 1) for entry in services["app"]["environment"])
    defaults = RasterClipLimits()
    for name, (attribute, _) in RETENTION_OVERRIDES.items():
        value = getattr(defaults, attribute)
        assert worker[name] == app[name] == f"${{EOLAB_{name}-{value}}}"
        assert f"EOLAB_{name}={value}" in example
    assert worker["EOLAB_WORKER_COUNT"] == app["EOLAB_WORKER_COUNT"] == (
        "${EOLAB_WORKER_COUNT-${EOLAB_PROCESSING_WORKER_COUNT-1}}"
    )
    assert "EOLAB_WORKER_COUNT=1" in example
    assert (
        worker["EOLAB_CPUS_PER_WORKER"]
        == app["EOLAB_CPUS_PER_WORKER"]
        == "${EOLAB_CPUS_PER_WORKER-2}"
    )
    assert "EOLAB_CPUS_PER_WORKER=2" in example


@pytest.mark.parametrize("value", ["1", "", "obsolete"])
def test_removed_execution_settings_cannot_limit_new_jobs(
    monkeypatch: pytest.MonkeyPatch,
    value: str,
) -> None:
    """Ignore obsolete execution ceilings even when old deployments still define them.

    Args:
        monkeypatch: Supplies deployment settings without affecting other tests.
        value: A tiny, empty or nonnumeric value that formerly blocked work or startup.
    """
    for suffix in (
        "PROCESS_MEMORY_BYTES",
        "MAX_EXECUTION_MEMORY_BYTES",
        "CONTAINER_MEMORY",
        "MAX_STORED_BYTES",
        "FREE_SPACE_FLOOR_BYTES",
        "EXECUTION_TIMEOUT_SECONDS",
        "MAX_WAITING_JOBS",
        "MAX_OWNER_WAITING_JOBS",
        "MAX_JOB_RECORDS",
    ):
        monkeypatch.setenv("PROCESSING_" + suffix, value)
    assert load_processing_limits() == RasterClipLimits()

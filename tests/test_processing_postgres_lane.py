"""Regression tests for the lane's required-coverage and build-input boundaries."""

import re
import shutil
import subprocess
import sys
import tarfile
from typing import Any, Literal

import pytest
import yaml

from scripts.processing_postgres_suite import SUITES
from scripts import test_processing_postgres as launcher

pytest_plugins = ["pytester"]


@pytest.mark.parametrize("smoke", [False, True])
@pytest.mark.parametrize("wait_result", [0, 1, "timeout"])
def test_runner_logs_precede_cleanup_after_exit_or_timeout(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    wait_result: int | Literal["timeout"],
    smoke: bool,
) -> None:
    """Preserve selection, logs and cleanup for both suites on exit or timeout.

    Args:
        monkeypatch: Replace Docker subprocesses without changing launcher flow.
        capsys: Capture runner output and the launcher's cleanup confirmation.
        wait_result: Container exit code, or a simulated Docker wait timeout.
        smoke: Select the four cases instead of the complete suite.
    """

    commands: list[list[str]] = []

    def run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Record Docker commands and supply the requested runner outcome.

        Args:
            args: Docker command and arguments.
            kwargs: Subprocess timeout and output options.

        Returns:
            Successful Docker response, including the container's exit code.

        Raises:
            subprocess.TimeoutExpired: When the runner wait simulates a timeout.
        """
        commands.append(args)
        if args[1] == "wait":
            assert kwargs["timeout"] == 24 * 60
            if wait_result == "timeout":
                raise subprocess.TimeoutExpired(args, kwargs["timeout"])
            return subprocess.CompletedProcess(args, 0, str(wait_result))
        if args[1] == "logs":
            assert "--timestamps" in args
            assert kwargs["stdout"] is None
            print("Runner output before cleanup")
        return subprocess.CompletedProcess(args, 0, "")

    monkeypatch.setattr(subprocess, "run", run)
    if wait_result == "timeout":
        with pytest.raises(subprocess.TimeoutExpired):
            launcher.run_suite("eolab-application:test", smoke=smoke)
    else:
        assert launcher.run_suite("eolab-application:test", smoke=smoke) == wait_result

    runner = next(
        c for c in commands if "/suite/scripts/processing_postgres_suite.py" in c
    )
    assert ("--smoke" in runner) == smoke
    assert "--dsn" in runner
    logs = next(i for i, command in enumerate(commands) if command[1] == "logs")
    removal = next(i for i, command in enumerate(commands) if command[1] == "rm")
    assert logs < removal
    assert commands[logs][-1] == commands[removal][-1]
    output = capsys.readouterr().out
    assert "Runner output before cleanup" in output
    assert "Processing test cleanup verified:" in output


@pytest.mark.parametrize("skip", [False, True])
def test_lane_turns_skips_into_failure(pytester: pytest.Pytester, skip: bool) -> None:
    """Use real pytest reports to prove a green skipped suite becomes nonzero.

    Args:
        pytester: Isolated pytest project for testing the coverage plugin itself.
        skip: Whether the synthetic store fixture skips its callers.
    """
    pytester.makeconftest(
        f"import sys\nsys.path.insert(0, {str(launcher.ROOT / 'scripts')!r})\n"
        "from processing_postgres_suite import RequiredDatabaseTests\n"
        "def pytest_configure(config):\n"
        "    config.pluginmanager.register(RequiredDatabaseTests())\n"
        "import pytest\n@pytest.fixture\ndef store():\n    "
        + ("pytest.skip('no database')" if skip else "return object()")
    )
    for name in SUITES:
        pytester.makepyfile(
            **{name.removesuffix(".py"): "def test_contract(store): pass"}
        )
    result = pytester.runpytest_subprocess("-q")
    assert result.ret == (pytest.ExitCode.TESTS_FAILED if skip else pytest.ExitCode.OK)


def test_lane_rejects_missing_module(pytester: pytest.Pytester) -> None:
    """Prevent a narrowed selection from masquerading as complete DB coverage.

    Args:
        pytester: Independent pytest collection project.
    """
    pytester.makepyfile(test_processing_jobs="def test_incomplete(): pass")
    pytester.makeconftest(
        f"import sys\nsys.path.insert(0, {str(launcher.ROOT / 'scripts')!r})\n"
        "from processing_postgres_suite import RequiredDatabaseTests\n"
        "def pytest_configure(config):\n"
        "    config.pluginmanager.register(RequiredDatabaseTests())\n"
    )
    result = pytester.runpytest_subprocess("-q")
    assert result.ret == pytest.ExitCode.USAGE_ERROR


@pytest.mark.parametrize(
    "fixture,expected",
    [
        ("store", pytest.ExitCode.OK),
        ("", pytest.ExitCode.USAGE_ERROR),
        ("unavailable", pytest.ExitCode.TESTS_FAILED),
    ],
)
def test_smoke_command_requires_four_real_store_cases(
    pytester: pytest.Pytester, fixture: str, expected: pytest.ExitCode
) -> None:
    """Exercise the smoke CLI with an unrelated test and one varying database case.

    Args:
        pytester: Isolated checkout with only the inputs needed by the smoke command.
        fixture: Real fixture name, missing fixture or one that skips setup.
        expected: Required exit code for this collection.
    """
    scripts = pytester.path / "scripts"
    tests = pytester.path / "tests"
    scripts.mkdir()
    tests.mkdir()
    command = scripts / "processing_postgres_suite.py"
    shutil.copyfile(launcher.ROOT / "scripts" / command.name, command)
    (pytester.path / "pyproject.toml").write_text("[tool.pytest.ini_options]\n")
    pytester.makeconftest(
        "import pytest\n"
        "def pytest_addoption(parser): parser.addoption('--processing-dsn')\n"
        "@pytest.fixture\ndef store(): return object()\n"
        "@pytest.fixture\ndef unavailable(store): pytest.skip('unavailable')\n"
    )
    (tests / "test_processing_jobs.py").write_text(
        "import pytest\n"
        "def test_global_admission_concurrency_fencing_and_restart_recovery(store): pass\n"
        "@pytest.mark.parametrize('whole,delay', [(True,False),(False,False)])\n"
        "def test_real_clip_worker_download_ranges_ownership_and_idempotency(store,whole,delay): assert whole\n"
        "def test_queued_cancellation_never_publishes(store): pass\n"
        "def test_unrelated(): assert False\n"
    )
    (tests / "test_processing_events_postgres.py").write_text(
        f"def test_job_changes_notify_only_commits_and_changed_public_state({fixture}): pass\n"
    )
    result = pytester.run(sys.executable, str(command), "--dsn", "fixture", "--smoke")
    assert result.ret == expected
    if expected == pytest.ExitCode.OK:
        result.stdout.fnmatch_lines(["*4 passed*"])


def test_cache_key_covers_only_dependency_build_inputs() -> None:
    """Invalidate the CI cache for every copied dependency and the recipe itself."""
    recipe = ".github/tests/processing-dependencies.Dockerfile"
    inputs = {recipe}
    for line in (launcher.ROOT / recipe).read_text(encoding="utf-8").splitlines():
        if line.startswith("COPY ") and not line.startswith("COPY --from="):
            sources = line.split()[1:-1]
            assert all(path.startswith("deployment/") for path in sources)
            inputs.update(sources)
    workflow = launcher.ROOT / ".github/workflows/processing-postgres.yml"
    steps = yaml.safe_load(workflow.read_text(encoding="utf-8"))["jobs"][
        "disposable-postgres"
    ]["steps"]
    cache = next(step for step in steps if step.get("id") == "dependencies")
    assert set(re.findall(r"'([^']+)'", cache["with"]["key"])) == inputs


@pytest.mark.parametrize("base", ["application", "dependencies", "cold"])
def test_image_context_installs_current_sources_only_when_needed(
    monkeypatch: pytest.MonkeyPatch,
    base: str,
) -> None:
    """Separate the current checkout from cached dependencies and installed images.

    Args:
        monkeypatch: Capture the build boundary without requiring a Docker daemon.
        base: Installed application, cached dependencies or a cold local build.
    """

    def inspect(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Check build inputs at the subprocess boundary.

        Args:
            args: Docker build argument vector.
            kwargs: Standard input archive and subprocess options.

        Returns:
            Successful Docker build result after archive assertions.
        """
        assert args[:2] == ["docker", "build"]
        with tarfile.open(fileobj=kwargs["stdin"], mode="r") as archive:
            names = archive.getnames()
            assert any(name.startswith("src/") for name in names) == (
                base != "application"
            )
            assert any(name.startswith("deployment/") for name in names) == (
                base == "cold"
            )
            assert not any(".env" in name or ".git" in name for name in names)
            assert "tests/test_processing_events_postgres.py" in names
            for fixture in (
                "catalog/migrations/0010_catalog_access_keys.sql",
                "catalog/migrations/0011_ask_usage.sql",
                "catalog/migrations/0012_local_data.sql",
                "tests/fixtures/saved-map-v5.json",
                "tests/fixtures/drawing-admission.json",
            ):
                assert (
                    archive.extractfile(fixture).read()
                    == (launcher.ROOT / fixture).read_bytes()
                )
            recipe = archive.extractfile("Dockerfile").read().decode()
            if base == "cold":
                assert recipe.startswith(
                    (
                        launcher.ROOT
                        / ".github/tests/processing-dependencies.Dockerfile"
                    ).read_text(encoding="utf-8")
                )
            else:
                assert recipe.startswith(f"FROM eolab-{base}:test\n")
            assert ("COPY src/ ./src/" in recipe) == (base != "application")
            assert ("python -m pip check" in recipe) == (base != "application")
            assert "ENTRYPOINT []" in recipe
        return subprocess.CompletedProcess(args, 0, "")

    monkeypatch.setattr(subprocess, "run", inspect)
    image = launcher.build_image(
        "eolab-application:test" if base == "application" else None,
        dependency_image="eolab-dependencies:test" if base == "dependencies" else None,
    )
    assert image.startswith("eolab-processing-test:")

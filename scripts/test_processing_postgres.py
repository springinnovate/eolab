"""Provision isolated Docker resources for the real Processing PostgreSQL tests."""

import argparse
from contextlib import contextmanager
import io
from pathlib import Path
import signal
import subprocess
import tarfile
import tempfile
import time
from typing import Iterator
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
LABEL = "org.eolab.processing-test"
POSTGRES_IMAGE = "postgres:16-bookworm"


def docker(*args: str, timeout: int = 120, capture: bool = True) -> str:
    """Run one bounded Docker command without shell interpolation.

    Args:
        args: Docker CLI arguments.
        timeout: Maximum command duration in seconds.
        capture: Capture output instead of streaming build/test logs.

    Returns:
        Captured standard output, or an empty string for streamed commands.

    Raises:
        subprocess.CalledProcessError: If Docker reports failure.
        subprocess.TimeoutExpired: If the command exceeds its deadline.
    """
    result = subprocess.run(
        ["docker", *args],
        check=True,
        text=True,
        timeout=timeout,
        stdout=subprocess.PIPE if capture else None,
    )
    return (result.stdout or "").strip()


def build_image(
    application_image: str | None, *, dependency_image: str | None = None
) -> str:
    """Build an isolated test image with the current tests and application.

    The default build includes the same dependency recipe that CI caches.
    A dependency image still requires installing the current checkout.

    Args:
        application_image: Optional installed application image to verify unchanged.
        dependency_image: Optional prebuilt test environment without the application.

    Returns:
        Test-only image tag; the caller must remove it after use.

    Raises:
        ValueError: If the image reference contains whitespace or an input is a symlink.
        subprocess.CalledProcessError: If image construction fails.
        subprocess.TimeoutExpired: If the Docker build exceeds its deadline.
    """
    base = application_image or dependency_image
    if base:
        if any(c.isspace() for c in base):
            raise ValueError("Expected a single Docker image reference")
        recipe = f"FROM {base}\nUSER root\nWORKDIR /suite\n"
    else:
        recipe = (ROOT / ".github/tests/processing-dependencies.Dockerfile").read_text(
            encoding="utf-8"
        ) + "\n"
    if application_image:
        recipe += (
            'RUN python -c "from nhi_terrestrial_integrity_modeling.prepared_runner '
            'import run_habitat_condition"\n'
            "RUN python -m venv --system-site-packages /test-venv "
            "&& /test-venv/bin/python -m pip install --no-cache-dir 'pytest==8.4.2'\n"
        )
    else:
        recipe += (
            "COPY pyproject.toml README.md LICENSE ./\nCOPY src/ ./src/\n"
            "RUN python -m pip install --no-cache-dir --no-deps --no-build-isolation . "
            "&& python -m pip check\n"
        )
    recipe += (
        "COPY pyproject.toml ./\nCOPY tests/ ./tests/\nCOPY scripts/ ./scripts/\n"
        "COPY catalog/migrations/ ./catalog/migrations/\n"
        "COPY services/jobs/job_service/ ./services/jobs/job_service/\n"
        "COPY docs/model-examples/ ./docs/model-examples/\n"
        "ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTEST_DISABLE_PLUGIN_AUTOLOAD=1\n"
        "ENV OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1\n"
        'ENV PYTHONPATH="" PYTEST_ADDOPTS=""\n'
        "USER 65534:65534\nENTRYPOINT []\nHEALTHCHECK NONE\n"
    )
    tag = f"eolab-processing-test:{uuid4().hex}"
    try:
        with tempfile.TemporaryFile() as context:
            with tarfile.open(fileobj=context, mode="w") as archive:
                encoded = recipe.encode()
                entry = tarfile.TarInfo("Dockerfile")
                entry.size = len(encoded)
                archive.addfile(entry, io.BytesIO(encoded))
                paths = [
                    ROOT / name for name in ("pyproject.toml", "README.md", "LICENSE")
                ]
                paths += [
                    ROOT / "catalog" / "migrations" / filename
                    for filename in (
                        "0010_catalog_access_keys.sql",
                        "0011_ask_usage.sql",
                        "0012_local_data.sql",
                    )
                ]
                paths += list((ROOT / "tests").rglob("*.py"))
                paths += list((ROOT / "services/jobs/job_service").rglob("*.py"))
                paths.append(ROOT / "tests" / "fixtures" / "saved-map-catalog.json")
                paths.append(ROOT / "tests" / "fixtures" / "saved-map-shared.json")
                paths.append(ROOT / "tests" / "fixtures" / "saved-map-v5.json")
                paths.append(ROOT / "tests" / "fixtures" / "drawing-admission.json")
                paths += [ROOT / "scripts" / "processing_postgres_suite.py"]
                paths += list((ROOT / "docs" / "model-examples").glob("*"))
                if not base:
                    paths += [
                        ROOT / "deployment" / name
                        for name in (
                            "build-beneficiaries.py",
                            "build-pyflwdir.py",
                            "beneficiaries-source.json",
                        )
                    ]
                    paths += list(
                        (ROOT / "deployment").glob("application-*-requirements.txt")
                    )
                if not application_image:
                    paths += list((ROOT / "src").rglob("*.py"))
                    paths += list((ROOT / "src").rglob("*.sql"))
                    paths += list(
                        (ROOT / "src" / "eolab_app" / "processing" / "recipes").glob(
                            "*.yaml"
                        )
                    )
                for path in sorted(paths):
                    if path.is_symlink():
                        raise ValueError(
                            f"Test build input must not be a symlink: {path}"
                        )
                    archive.add(path, arcname=path.relative_to(ROOT), recursive=False)
            context.seek(0)
            subprocess.run(
                ["docker", "build", "--tag", tag, "-"],
                stdin=context,
                check=True,
                timeout=900,
            )
    except BaseException:
        subprocess.run(["docker", "image", "rm", tag], timeout=30, check=False)
        raise
    return tag


@contextmanager
def disposable_database() -> Iterator[tuple[str, str, str]]:
    """Own one private network and PostgreSQL container, including failed startup.

    Yields:
        Unique run name, network name and explicit disposable DSN.

    Raises:
        RuntimeError: If PostgreSQL is not ready within sixty seconds.
        subprocess.CalledProcessError: If provisioning or verified cleanup fails.
    """
    name = f"eolab_processing_test_{uuid4().hex}"
    network = name + "_network"
    password = uuid4().hex
    print(f"Processing test run: {name}", flush=True)
    try:
        docker("network", "create", "--internal", "--label", f"{LABEL}={name}", network)
        docker(
            "run",
            "--detach",
            "--name",
            name,
            "--label",
            f"{LABEL}={name}",
            "--network",
            network,
            "--network-alias",
            "database",
            "--tmpfs",
            "/var/lib/postgresql/data:rw",
            "--memory",
            "512m",
            "--env",
            f"POSTGRES_DB={name}",
            "--env",
            "POSTGRES_USER=processing_test",
            "--env",
            f"POSTGRES_PASSWORD={password}",
            POSTGRES_IMAGE,
        )
        for _ in range(60):
            ready = subprocess.run(
                [
                    "docker",
                    "exec",
                    name,
                    "pg_isready",
                    "-U",
                    "processing_test",
                    "-d",
                    name,
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            if ready.returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("Disposable PostgreSQL did not become ready")
        yield name, network, (
            f"postgresql://processing_test:{password}@database:5432/{name}?connect_timeout=3"
        )
    finally:
        # Removal is limited to exact, generated names; never prune shared resources.
        for container in (name + "_runner", name):
            subprocess.run(
                ["docker", "rm", "--force", "--volumes", container],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=30,
            )
        subprocess.run(
            ["docker", "network", "rm", network],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
        )
        if docker("ps", "-aq", "--filter", f"label={LABEL}={name}") or docker(
            "network", "ls", "-q", "--filter", f"label={LABEL}={name}"
        ):
            raise RuntimeError(f"Disposable resources remain for {name}")
        print(f"Processing test cleanup verified: {name}", flush=True)


def run_suite(image: str, *, smoke: bool = False, inject_failure: bool = False) -> int:
    """Run selected tests in a disposable database and print logs before cleanup.

    Timestamped logs are printed even when the runner times out or is interrupted.

    Args:
        image: Prepared test image.
        smoke: Run just the four required smoke cases.
        inject_failure: Exercise failure cleanup with a deliberately failing command.

    Returns:
        Container exit status.

    Raises:
        subprocess.CalledProcessError: If Docker execution fails.
        subprocess.TimeoutExpired: If the suite exceeds 24 minutes or a
            Docker command exceeds its deadline.
    """

    with disposable_database() as (name, network, dsn):
        command = [
            "/test-venv/bin/python",
            "/suite/scripts/processing_postgres_suite.py",
            "--dsn",
            dsn,
        ]
        if smoke:
            command.append("--smoke")
        if inject_failure:
            command = [
                "/test-venv/bin/python",
                "-c",
                "from pathlib import Path; import pytest; "
                "p=Path('/tmp/test_injected.py'); "
                "p.write_text('def test_injected_failure():\\n    assert False\\n'); "
                "raise SystemExit(pytest.main(['-p','no:cacheprovider',str(p)]))",
            ]
        docker(
            "run",
            "--detach",
            "--name",
            name + "_runner",
            "--label",
            f"{LABEL}={name}",
            "--network",
            network,
            "--read-only",
            "--tmpfs",
            # Keep capacity above Processing's existing 2 GiB free-space floor.
            "/tmp:rw,exec,size=4g",
            "--memory",
            "2g",
            "--env",
            "OPENBLAS_NUM_THREADS=1",
            "--env",
            "OMP_NUM_THREADS=2",
            "--env",
            "NUMBA_CACHE_DIR=/tmp/eolab-numba-cache",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            image,
            *command,
        )
        print(f"Processing test runner started: {name}", flush=True)
        try:
            # Reserve time outside the test run for image builds and verified cleanup.
            return int(docker("wait", name + "_runner", timeout=24 * 60))
        finally:
            docker("logs", "--timestamps", name + "_runner", timeout=30, capture=False)


def interrupt(signum: int, frame: object) -> None:
    """Unwind owned resources on a catchable termination signal.

    Args:
        signum: Received signal number.
        frame: Interrupted interpreter frame.

    Raises:
        KeyboardInterrupt: Always, allowing finally blocks to clean up.
    """
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    raise KeyboardInterrupt


def main() -> int:
    """Build the test image and run the requested disposable PostgreSQL suite.

    Returns:
        Zero for success, nonzero for test, infrastructure or interruption failure.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    images = parser.add_mutually_exclusive_group()
    images.add_argument(
        "--application-image", help="Verify this installed application image"
    )
    images.add_argument(
        "--dependency-image",
        help="Install this checkout on the cached test dependencies",
    )
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument(
        "--smoke", action="store_true", help="Run four real database cases"
    )
    selection.add_argument(
        "--inject-failure", action="store_true", help=argparse.SUPPRESS
    )
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    image = None
    try:
        image = build_image(
            args.application_image, dependency_image=args.dependency_image
        )
        docker("pull", POSTGRES_IMAGE, timeout=300, capture=False)
        return run_suite(image, smoke=args.smoke, inject_failure=args.inject_failure)
    except KeyboardInterrupt:
        return 130
    finally:
        if image:
            docker("image", "rm", image)


if __name__ == "__main__":
    raise SystemExit(main())

"""Select GitHub Actions checks from the files changed in a pull request or push."""

import argparse
from collections.abc import Iterable, Sequence
import fnmatch
from functools import cache
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
from typing import Literal

from processing_postgres_suite import EXTRA_TESTS, SUITES

CHECK_NAMES = (
    "application",
    "frontend",
    "reproducibility",
    "processing",
    "processing_full",
    "catalog",
)
DOCUMENTATION_FILES = {"README.md", "LICENSE", "AGENTS.md", ".gitignore"}
DOCUMENTATION_SUFFIXES = {
    ".md",
    ".markdown",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".svg",
    ".webp",
    ".avif",
}
REPRODUCIBILITY_FILES = {
    "deployment/install-gdal.sh",
    "Dockerfile.app",
    ".dockerignore",
    "pyproject.toml",
    "frontend/package.json",
    "frontend/package-lock.json",
    "deployment/application-build-report.py",
    "deployment/build-pyflwdir.py",
    "deployment/build-beneficiaries.py",
    "deployment/beneficiaries-source.json",
}
PROCESSING_FILES = {
    "deployment/install-gdal.sh",
    "deployment/build-pyflwdir.py",
    "pyproject.toml",
    "deployment/build-beneficiaries.py",
    "deployment/beneficiaries-source.json",
    "scripts/processing_postgres_suite.py",
    "scripts/test_processing_postgres.py",
    "scripts/verify_processing_postgres.py",
    "tests/test_processing_postgres_lane.py",
    "tests/test_model_progress.py",
    "catalog/migrations/0010_catalog_access_keys.sql",
    "catalog/migrations/0011_ask_usage.sql",
    "catalog/migrations/0012_local_data.sql",
    "src/eolab_app/local_data/store.py",
    "src/eolab_app/local_data/worker.py",
    "src/eolab_app/raster/local_data.py",
    "src/eolab_app/routes/local_data.py",
    "src/eolab_app/ask.py",
    "src/eolab_app/catalog_keys.py",
    "src/eolab_app/catalog/pgstac.py",
    "src/eolab_app/catalog/search_counts.py",
    "src/eolab_app/worker_cli.py",
    "src/eolab_app/processing/habitat_preparation_selections.py",
    "src/eolab_app/processing/models.py",
    "src/eolab_app/processing/native_processes.py",
    "src/eolab_app/processing/service.py",
    "src/eolab_app/processing/worker.py",
    "src/eolab_app/routes/catalog.py",
    "src/eolab_app/routes/job_executor.py",
    "src/eolab_infrastructure/worker_cpus.py",
}
PROCESSING_TESTS = {f"tests/{case.split('::')[0]}" for case in SUITES + EXTRA_TESTS}
CATALOG_FILES = {
    "docker-compose.yml",
    "Dockerfile.catalog-migrate",
    "Dockerfile.stac-api",
    "deployment/patch-stac-nonspatial.py",
    "tests/test_stac_provider_patch.py",
    "deployment/application-runtime-requirements.txt",
    "tests/test_catalog_ingestion_postgres.py",
    "tests/test_catalog_descriptor_postgres.py",
    "tests/fixtures/catalog_descriptors/public-items.json",
    "src/eolab_app/catalog/models.py",
    "scripts/test_catalog_postgres.py",
    "scripts/test_processing_postgres.py",
}


def is_documentation_path(path: str) -> bool:
    """Identify prose and screenshot changes that do not need application tests.

    Args:
        path: Repository-relative Git path, using forward slashes.

    Returns:
        Whether the path is an explicitly named root document or a Markdown or
        image file under docs. Executable model examples remain test inputs.
    """
    return path in DOCUMENTATION_FILES or (
        path.startswith("docs/")
        and not path.startswith("docs/model-examples/")
        and PurePosixPath(path).suffix.lower() in DOCUMENTATION_SUFFIXES
    )


def is_frontend_source_or_test(path: str) -> bool:
    """Identify browser sources and tests covered by the frontend build and suites.

    Args:
        path: Repository-relative Git path, including paths removed by a change.

    Returns:
        True for the application entry page or a known browser file type under
        the frontend source, test or test-support directories.
    """
    return path == "frontend/index.html" or (
        path.startswith(("frontend/src/", "frontend/test/", "frontend/test-support/"))
        and PurePosixPath(path).suffix in {".css", ".geojson", ".html", ".js", ".svg"}
    )


@cache
def imported_test_modules() -> set[str]:
    """Find test modules that also supply fixtures or helpers to other tests.

    Returns:
        Repository-relative filenames for test imports in the current checkout.
        A shared helper can affect PostgreSQL even if pytest never collects its
        own tests in the database suite.
    """
    tests = Path(__file__).resolve().parents[1] / "tests"
    imports = re.compile(r"^\s*(?:from|import)\s+(?:tests\.)?(test_\w+)\b", re.M)
    return {
        f"tests/{name}.py"
        for source in tests.rglob("*.py")
        for name in imports.findall(source.read_text(encoding="utf-8"))
    }


def needs_full_processing_tests(path: str) -> bool:
    """Identify changes that need the full database suite before merging.

    Args:
        path: Repository-relative path, including deletions and old rename paths.

    Returns:
        True for database, worker, scheduler, dependency and test suite inputs.
    """
    if path in PROCESSING_FILES or path in PROCESSING_TESTS:
        return True
    if path.startswith("tests/"):
        return (
            not PurePosixPath(path).match("tests/test_*.py")
            or (path.endswith("_postgres.py") and path not in CATALOG_FILES)
            or path in imported_test_modules()
        )
    return path.startswith(
        (
            "src/eolab_jobs/",
            "src/eolab_jobs_protocol/",
            "src/eolab_app/execution/",
            "src/eolab_app/processing/job_",
            "services/jobs/job_service/",
            "docs/model-examples/",
        )
    ) or (path.startswith("src/") and path.endswith((".sql", "/store.py")))


def select_checks(
    paths: Iterable[str], *, event: Literal["pull_request", "push"]
) -> dict[str, bool]:
    """Choose frontend, full application, build and database checks for a Git diff.

    Every application change builds and tests the frontend. Pull requests
    confined to browser files and optional documentation also run the Python
    contracts that read browser files. A push or any other application input
    selects the full application suite. Relevant pushes and ordinary backend
    PRs run a database smoke check. Sensitive PRs also run the complete suite.

    Args:
        paths: Changed repository-relative Git paths, including deleted paths and
            both names of renamed files.
        event: Whether the change is being reviewed or has been pushed to main.

    Returns:
        Boolean choices for the full application, frontend, reproducibility,
        Processing smoke, full Processing and Catalog database checks. An empty or
        documentation-only diff selects no checks.
    """
    checks = dict.fromkeys(CHECK_NAMES, False)
    for path in paths:
        if path.startswith((".github/workflows/", ".github/tests/")) or path == (
            "scripts/select_ci_checks.py"
        ):
            return dict.fromkeys(CHECK_NAMES, True) | {
                "processing_full": event == "pull_request"
            }
        if is_documentation_path(path):
            continue
        checks["frontend"] = True
        if event == "pull_request" and is_frontend_source_or_test(path):
            continue
        checks["application"] = True
        application_requirements = fnmatch.fnmatchcase(
            path, "deployment/application-*-requirements.txt"
        )
        if path in REPRODUCIBILITY_FILES or application_requirements:
            checks["reproducibility"] = True
        if application_requirements or needs_full_processing_tests(path):
            checks["processing"] = True
            checks["processing_full"] = event == "pull_request"
        elif path.startswith("src/"):
            checks["processing"] = True
        if path.startswith("catalog/") or path in CATALOG_FILES:
            checks["catalog"] = True
    return checks


def get_changed_paths(
    event: Literal["pull_request", "push"], base: str, head: str
) -> list[str]:
    """Read changed paths from the current Git checkout without rename detection.

    Pull requests compare the branch with its merge base; pushes compare the two
    revisions directly. Disabling rename detection includes both the old and new
    paths so moving code into a documentation directory cannot skip its tests.

    Args:
        event: GitHub event whose comparison semantics apply.
        base: Base revision available in the checkout's full history.
        head: Revision being tested, normally HEAD.

    Returns:
        Changed file paths, decoded with the filesystem's filename handling.

    Raises:
        subprocess.CalledProcessError: If Git cannot compare the revisions.
        OSError: If Git cannot be started.
    """
    revisions = [f"{base}...{head}"] if event == "pull_request" else [base, head]
    result = subprocess.run(
        ["git", "diff", "--name-only", "-z", "--no-renames", *revisions, "--"],
        check=True,
        stdout=subprocess.PIPE,
    )
    return [os.fsdecode(path) for path in result.stdout.split(b"\0") if path]


def main(argv: Sequence[str] | None = None) -> int:
    """Print the checks selected for a GitHub event as lowercase key=value lines.

    Missing or all-zero base revisions conservatively select every check. Manual
    dispatch and the nightly run select every check. Manual dispatch can omit
    the two cold builds.
    A real Git comparison failure exits unsuccessfully rather than skipping work.

    Args:
        argv: Command-line arguments, or None to read the process arguments.

    Returns:
        Zero after printing choices, or Git's nonzero comparison exit status.

    Raises:
        OSError: If Git cannot be started.
        SystemExit: If command-line arguments are invalid.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--event",
        required=True,
        choices=("pull_request", "push", "workflow_dispatch", "schedule"),
    )
    parser.add_argument("--base", default="")
    parser.add_argument("--head", default="HEAD")
    parser.add_argument("--reproducibility", choices=("true", "false"), default="true")
    args = parser.parse_args(argv)
    if args.event in ("workflow_dispatch", "schedule"):
        checks = dict.fromkeys(CHECK_NAMES, True)
        checks["reproducibility"] = args.reproducibility == "true"
    elif not args.base or not args.base.strip("0"):
        checks = dict.fromkeys(CHECK_NAMES, True)
    else:
        try:
            checks = select_checks(
                get_changed_paths(args.event, args.base, args.head), event=args.event
            )
        except subprocess.CalledProcessError as error:
            return error.returncode
    for name in CHECK_NAMES:
        print(f"{name}={str(checks[name]).lower()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

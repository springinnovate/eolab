"""Check CI path rules directly and exercise Git comparisons through the CLI."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SELECTOR = Path(__file__).resolve().parents[2] / "scripts" / "select_ci_checks.py"
APPLICATION_CHECKS = {"application", "frontend"}
FULL_PROCESSING = APPLICATION_CHECKS | {"processing", "processing_full"}
CHECK_NAMES = FULL_PROCESSING | {"reproducibility", "catalog"}


class PathSelectionTests(unittest.TestCase):
    """Check individual inputs without constructing a Git history."""

    def test_representative_inputs_select_their_owning_checks(self) -> None:
        """Check all six pull request decisions for each path in isolation."""
        with patch.object(sys, "path", [str(SELECTOR.parent), *sys.path]):
            from select_ci_checks import select_checks

        application_processing = APPLICATION_CHECKS | {"processing"}
        cases = (
            ("src/eolab_app/raster/models.py", application_processing),
            (
                "src/eolab_app/catalog/models.py",
                application_processing | {"catalog"},
            ),
            ("src/eolab_app/catalog/scanner.py", application_processing),
            ("tests/test_temporal_source_access.py", FULL_PROCESSING),
            ("tests/test_compose_configuration.py", APPLICATION_CHECKS),
            ("tests/test_polygon_selection_footprint.py", APPLICATION_CHECKS),
            ("tests/test_processing_jobs.py", FULL_PROCESSING),
            ("tests/test_job_lifecycle.py", FULL_PROCESSING),
            ("tests/test_ask_conversation.py", FULL_PROCESSING),
            ("tests/conftest.py", FULL_PROCESSING),
            ("tests/test_future_postgres.py", FULL_PROCESSING),
            (
                "tests/test_catalog_ingestion_postgres.py",
                APPLICATION_CHECKS | {"catalog"},
            ),
            ("src/eolab_jobs/schema_33.sql", FULL_PROCESSING),
            ("src/eolab_jobs/scheduling.py", FULL_PROCESSING),
            ("src/eolab_app/processing/worker.py", FULL_PROCESSING),
            ("src/eolab_app/processing/job_store.py", FULL_PROCESSING),
            (
                "src/eolab_app/processing/habitat_preparation_selections.py",
                FULL_PROCESSING,
            ),
            ("src/eolab_app/drawings/store.py", FULL_PROCESSING),
            ("services/jobs/job_service/app.py", FULL_PROCESSING),
            ("catalog/migrations/0011_ask_usage.sql", FULL_PROCESSING | {"catalog"}),
            ("catalog/migrations/0012_local_data.sql", FULL_PROCESSING | {"catalog"}),
            ("src/eolab_app/local_data/worker.py", FULL_PROCESSING),
            ("frontend/src/catalog/catalog-pane.js", {"frontend"}),
            ("frontend/index.html", {"frontend"}),
            ("frontend/src/style.css", {"frontend"}),
            ("frontend/test-support/workspace-presentation.html", {"frontend"}),
            ("frontend/vite.config.js", APPLICATION_CHECKS),
            ("frontend/src/future.build-input", APPLICATION_CHECKS),
            ("frontend/package.json", APPLICATION_CHECKS | {"reproducibility"}),
            ("frontend/package-lock.json", APPLICATION_CHECKS | {"reproducibility"}),
            ("Dockerfile.app", APPLICATION_CHECKS | {"reproducibility"}),
            (".dockerignore", APPLICATION_CHECKS | {"reproducibility"}),
            ("deployment/application-runtime-requirements.txt", CHECK_NAMES),
            (
                "deployment/application-gdal-requirements.txt",
                FULL_PROCESSING | {"reproducibility"},
            ),
            (
                "deployment/install-gdal.sh",
                FULL_PROCESSING | {"reproducibility"},
            ),
            (
                "deployment/build-beneficiaries.py",
                FULL_PROCESSING | {"reproducibility"},
            ),
            (
                "deployment/build-pyflwdir.py",
                FULL_PROCESSING | {"reproducibility"},
            ),
            (
                "catalog/migrations/0007_partition_maintenance_locking.sql",
                APPLICATION_CHECKS | {"catalog"},
            ),
            ("Dockerfile.catalog-migrate", APPLICATION_CHECKS | {"catalog"}),
            ("docker-compose.yml", APPLICATION_CHECKS | {"catalog"}),
            (
                "scripts/test_processing_postgres.py",
                FULL_PROCESSING | {"catalog"},
            ),
            ("scripts/test_catalog_postgres.py", APPLICATION_CHECKS | {"catalog"}),
            ("docs/model-examples/raster-summary.run.yaml", FULL_PROCESSING),
            (".github/workflows/application-build-inputs.yml", CHECK_NAMES),
            (".github/tests/test_select_ci_checks.py", CHECK_NAMES),
            ("scripts/select_ci_checks.py", CHECK_NAMES),
            ("future-component/input.new-format", APPLICATION_CHECKS),
        )
        for name, enabled in cases:
            with self.subTest(path=name):
                self.assertEqual(
                    select_checks([name], event="pull_request"),
                    {check: check in enabled for check in CHECK_NAMES},
                )


class SelectCiChecksTests(unittest.TestCase):
    """Exercise changed-file and event behavior without touching checkout history."""

    def setUp(self) -> None:
        """Create a private repository with an initial documentation commit."""
        temporary = tempfile.TemporaryDirectory(prefix="eolab-ci-selection-")
        self.addCleanup(temporary.cleanup)
        self.repository = Path(temporary.name)
        self.git("init", "--initial-branch=main")
        self.git("config", "user.name", "CI selection fixture")
        self.git("config", "user.email", "ci-fixture@example.invalid")
        self.baseline = self.commit_files({"README.md": "Initial documentation\n"})

    def git(self, *arguments: str) -> str:
        """Run Git only inside this test's temporary repository.

        Args:
            arguments: Git subcommand and its arguments.

        Returns:
            Standard output with surrounding whitespace removed.

        Raises:
            subprocess.CalledProcessError: If the fixture command fails.
            subprocess.TimeoutExpired: If Git does not finish within 30 seconds.
        """
        return subprocess.run(
            [
                "git",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.autocrlf=false",
                "-C",
                str(self.repository),
                *arguments,
            ],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        ).stdout.strip()

    def commit_files(self, changes: dict[str, str | None]) -> str:
        """Commit specified file contents or deletions in the fixture repository.

        Args:
            changes: Repository-relative paths mapped to contents, or None to delete.

        Returns:
            Commit SHA containing the requested changes.

        Raises:
            OSError: If a fixture file cannot be written or removed.
            subprocess.CalledProcessError: If Git cannot record the changes.
            subprocess.TimeoutExpired: If a Git command exceeds its deadline.
        """
        for name, contents in changes.items():
            path = self.repository / name
            if contents is None:
                path.unlink()
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(contents, encoding="utf-8")
        self.git("add", "--all")
        self.git("commit", "--no-gpg-sign", "-m", "Update fixture inputs")
        return self.git("rev-parse", "HEAD")

    def run_selector(
        self,
        event: str = "pull_request",
        *,
        base: str | None = None,
        head: str = "HEAD",
        reproducibility: bool | None = None,
    ) -> subprocess.CompletedProcess[str]:
        """Execute the public selector CLI against the temporary Git repository.

        Args:
            event: GitHub event supplied to the CLI.
            base: Comparison commit, defaulting to the fixture's initial commit.
            head: Comparison endpoint, defaulting to the current fixture commit.
            reproducibility: Optional manual choice; omit to test the CLI default.

        Returns:
            Completed CLI process, including its exact output and exit status.

        Raises:
            OSError: If the Python interpreter cannot be launched.
            subprocess.TimeoutExpired: If the CLI exceeds 30 seconds.
        """
        command = [
            sys.executable,
            "-B",
            str(SELECTOR),
            "--event",
            event,
            "--base",
            self.baseline if base is None else base,
            "--head",
            head,
        ]
        if reproducibility is not None:
            command.extend(
                ["--reproducibility", "true" if reproducibility else "false"]
            )
        return subprocess.run(
            command,
            cwd=self.repository,
            capture_output=True,
            text=True,
            timeout=30,
        )

    def assert_selection(
        self,
        enabled: set[str],
        event: str = "pull_request",
        *,
        base: str | None = None,
        head: str = "HEAD",
        reproducibility: bool | None = None,
    ) -> None:
        """Check the CLI exit status and every check decision printed for Actions.

        Args:
            enabled: Names of checks expected to be selected.
            event: GitHub event supplied to the CLI.
            base: Comparison commit, defaulting to the initial fixture commit.
            head: Comparison endpoint, defaulting to the current fixture commit.
            reproducibility: Optional manual choice passed unchanged to the CLI.
        """
        result = self.run_selector(
            event, base=base, head=head, reproducibility=reproducibility
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(len(lines), len(CHECK_NAMES), result.stdout)
        decisions = dict(line.split("=", 1) for line in lines)
        self.assertEqual(set(decisions), CHECK_NAMES)
        self.assertTrue(all(value in {"true", "false"} for value in decisions.values()))
        self.assertEqual(
            {name for name, value in decisions.items() if value == "true"}, enabled
        )

    def test_frontend_pull_request_and_main_push(self) -> None:
        """Run browser coverage on a presentation PR and full coverage after merge."""
        self.commit_files(
            {
                "frontend/src/processing/presentation.js": "export const label = 'Run'",
                "frontend/test/models/view.test.js": "// Check the displayed label",
                "README.md": "Updated run instructions\n",
            }
        )
        self.assert_selection({"frontend"})
        self.assert_selection(APPLICATION_CHECKS, event="push")
        self.commit_files({"tests/fixtures/saved-map-shared.json": "{}"})
        self.assert_selection(FULL_PROCESSING)

    def test_processing_coverage_for_mixed_changes_and_merges(self) -> None:
        """Keep the strongest PR coverage and use the short check after merge."""
        self.commit_files(
            {
                "frontend/src/main.js": "changed",
                "tests/test_compose_configuration.py": "independent",
            }
        )
        for event in ("pull_request", "push"):
            self.assert_selection(APPLICATION_CHECKS, event=event)
        self.commit_files(
            {
                "src/eolab_app/processing/worker.py": "worker",
                "src/eolab_app/raster/models.py": "other backend",
            }
        )
        self.assert_selection(FULL_PROCESSING)
        self.assert_selection(APPLICATION_CHECKS | {"processing"}, event="push")
        self.commit_files({".github/workflows/processing-postgres.yml": "policy"})
        self.assert_selection(CHECK_NAMES)
        self.assert_selection(CHECK_NAMES - {"processing_full"}, event="push")

    def test_documentation_only_changes_and_no_changes_skip_work(self) -> None:
        """Leave prose, screenshots and an unchanged tree out of expensive suites."""
        self.assert_selection(set())
        self.commit_files(
            {
                "README.md": "Updated usage guidance\n",
                "docs/habitat-condition.md": "Model usage notes\n",
                "docs/images/model-card.png": "Screenshot fixture bytes\n",
            }
        )
        self.assert_selection(set())
        self.assert_selection(set(), event="push")

    def test_documentation_does_not_hide_a_runtime_change(self) -> None:
        """Select application coverage when one commit mixes prose and code."""
        self.commit_files(
            {
                "README.md": "Updated usage guidance\n",
                "src/eolab_app/raster/models.py": "Runtime change\n",
            }
        )
        self.assert_selection(APPLICATION_CHECKS | {"processing"})

    def test_renaming_code_to_documentation_keeps_the_old_path(self) -> None:
        """Treat removing runtime code as relevant even when its new path is prose."""
        base = self.commit_files({"src/eolab_app/retired.py": "Retained contents\n"})
        (self.repository / "docs").mkdir()
        self.git("mv", "src/eolab_app/retired.py", "docs/retired.md")
        self.git("commit", "--no-gpg-sign", "-m", "Move fixture contents")
        self.assert_selection(APPLICATION_CHECKS | {"processing"}, base=base)

    def test_deleted_code_still_selects_its_checks(self) -> None:
        """Detect deleted files without relying on their presence in the worktree."""
        base = self.commit_files({"src/eolab_app/deleted.py": "Runtime input\n"})
        self.commit_files({"src/eolab_app/deleted.py": None})
        self.assert_selection(APPLICATION_CHECKS | {"processing"}, base=base)

    def test_pull_requests_use_the_merge_base_when_the_base_advances(self) -> None:
        """Exclude base-only changes for PRs while pushes compare exact endpoints."""
        self.git("checkout", "-b", "fixture-feature")
        feature = self.commit_files({"README.md": "Feature documentation\n"})
        self.git("checkout", "main")
        advanced_base = self.commit_files(
            {"src/eolab_app/raster/models.py": "Base branch runtime change\n"}
        )
        self.assert_selection(set(), base=advanced_base, head=feature)
        self.assert_selection(
            APPLICATION_CHECKS | {"processing"},
            event="push",
            base=advanced_base,
            head=feature,
        )

    def test_pushes_include_all_changes_since_the_before_commit(self) -> None:
        """Include earlier code changes when the final pushed commit changes prose."""
        self.commit_files({"src/eolab_app/raster/models.py": "Runtime change\n"})
        self.commit_files({"README.md": "Later documentation change\n"})
        self.assert_selection(APPLICATION_CHECKS | {"processing"}, event="push")

    def test_manual_dispatch_runs_all_or_omits_only_reproducibility(self) -> None:
        """Preserve full manual verification and the explicit regular-check option."""
        self.assert_selection(CHECK_NAMES, event="schedule")
        self.assert_selection(CHECK_NAMES, event="workflow_dispatch")
        self.assert_selection(
            FULL_PROCESSING | {"catalog"},
            event="workflow_dispatch",
            reproducibility=False,
        )

    def test_manual_reproducibility_choice_does_not_override_changed_inputs(
        self,
    ) -> None:
        """Require build-input checks on PRs and pushes regardless of a manual flag."""
        self.commit_files({"Dockerfile.app": "Changed base image pin\n"})
        for event in ("pull_request", "push"):
            with self.subTest(event=event):
                self.assert_selection(
                    APPLICATION_CHECKS | {"reproducibility"},
                    event=event,
                    reproducibility=False,
                )

    def test_missing_or_zero_base_conservatively_selects_all_checks(self) -> None:
        """Avoid skipping coverage for events without a usable comparison commit."""
        for event in ("pull_request", "push"):
            for base in ("", "0" * 40):
                with self.subTest(event=event, base=base):
                    self.assert_selection(CHECK_NAMES, event=event, base=base)

    def test_git_errors_fail_without_emitting_successful_decisions(self) -> None:
        """Propagate invalid comparison references instead of quietly skipping work."""
        for base, head in (("missing-base", "HEAD"), (self.baseline, "missing-head")):
            with self.subTest(base=base, head=head):
                result = self.run_selector(base=base, head=head)
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(result.stderr.strip())
                self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()

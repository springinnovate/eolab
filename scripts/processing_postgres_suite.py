"""Select and run the real Processing database tests without allowing skips."""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import pytest

SUITES = (
    "test_vector_summary_postgres.py",
    "test_habitat_bulk_preparation_jobs.py",
    "test_habitat_preparation_jobs.py",
    "test_habitat_input_reuse_postgres.py",
    "test_habitat_preparation_selections_postgres.py",
    "test_vector_field_values_postgres.py",
    "test_temporal_processing_postgres.py",
    "test_temporal_series_processing_postgres.py",
    "test_processing_private_inputs_postgres.py",
    "test_processing_uploaded_vectors.py",
    "test_processing_uploaded_rasters.py",
    "test_model_artifact_previews_postgres.py",
    "test_model_artifacts_postgres.py",
    "test_model_vector_results_postgres.py",
    "test_model_runs_postgres.py",
    "test_model_generated_inputs_postgres.py",
    "test_processing_jobs.py",
    "test_processing_admission_postgres.py",
    "test_annotation_sessions_postgres.py",
    "test_saved_maps_postgres.py",
    "test_planning_tools_postgres.py",
    "test_planning_scenarios_postgres.py",
    "test_planning_scenarios_http_postgres.py",
    "test_drawings_postgres.py",
    "test_planning_drawings_postgres.py",
    "test_processing_calculations.py",
    "test_processing_unified_calculations.py",
    "test_processing_shared_jobs.py",
    "test_processing_concurrency.py",
    "test_catalog_scheduling_postgres.py",
    "test_scheduling_priority_postgres.py",
    "test_raster_statistics_postgres.py",
    "test_raster_pixel_postgres.py",
    "test_raster_upload_scheduling_postgres.py",
    "test_vector_field_scheduling_postgres.py",
    "test_processing_connection_pool.py",
    "test_calculation_cache_postgres.py",
    "test_polygon_summary_areas_postgres.py",
    "test_polygon_edit_scheduling_postgres.py",
    "test_processing_events_postgres.py",
    "test_processing_area_limits.py",
    "test_processing_ground_area.py",
)

# These modules mix real database cases with other tests. Keep their exact
# selections available to the changed-file selector without installing pytest.
EXTRA_TESTS = (
    "test_catalog_access_keys.py::test_redeem_replace_and_revoke_across_browsers",
    "test_ask_conversation.py::test_shared_allowance_and_revocation",
    "test_processing_database_safety.py",
    "test_processing_upload_retention.py",
    "test_model_definitions.py::test_installed_summary_matches_approved_example_and_round_trips",
    "test_job_lifecycle.py",
    "test_jobs_client.py",
    "test_job_service.py::test_success_lifecycle_through_real_boundary",
    "test_job_service.py::test_vector_job_rechecks_catalog_access_on_retry_and_result",
    "test_selection_jobs.py::test_lasso_respects_jobs_timeout_ceiling",
    "test_selection_jobs.py::test_users_queue_selections_ahead_of_waiting_outlines",
    "test_downstream_model.py",
)
SMOKE_TESTS = (
    "test_processing_jobs.py::test_global_admission_concurrency_fencing_and_restart_recovery",
    "test_processing_jobs.py::test_real_clip_worker_download_ranges_ownership_and_idempotency[True-False]",
    "test_processing_jobs.py::test_queued_cancellation_never_publishes",
    "test_processing_events_postgres.py::test_job_changes_notify_only_commits_and_changed_public_state",
)


class RequiredDatabaseTests:
    """Require the selected real database coverage and reject skipped phases."""

    def __init__(self, *, smoke: bool = False) -> None:
        """Choose the coverage required of one pytest invocation.

        Args:
            smoke: Require exactly the four smoke cases instead of all modules.
        """
        self.smoke = smoke
        self.skipped = False

    def pytest_collection_finish(self, session: pytest.Session) -> None:
        """Require the selected cases or modules and their real store fixtures.

        Args:
            session: Completed pytest collection.

        Raises:
            pytest.UsageError: If coverage is incomplete or a store fixture is absent.
        """
        import pytest

        present = {item.path.name for item in session.items}
        if self.smoke:
            collected = [f"{item.path.name}::{item.name}" for item in session.items]
            if sorted(collected) != sorted(SMOKE_TESTS):
                raise pytest.UsageError("All four PostgreSQL smoke cases are required")
        elif not set(SUITES).issubset(present):
            raise pytest.UsageError(
                "The complete Processing PostgreSQL suite is required"
            )
        if any(
            (self.smoke or item.path.name in SUITES)
            and "store" not in item.fixturenames
            for item in session.items
        ):
            raise pytest.UsageError(
                "Every PostgreSQL test must use the real store fixture"
            )

    def pytest_runtest_logreport(self, report: pytest.TestReport) -> None:
        """Remember skipped setup, call or teardown, including expected failures.

        Args:
            report: Outcome of a collected test phase.
        """
        self.skipped |= report.skipped

    def pytest_sessionfinish(self, session: pytest.Session) -> None:
        """Fail the test run if any setup, test or teardown was skipped.

        Args:
            session: Pytest result whose exit status is finalized here.
        """
        if self.skipped:
            import pytest

            session.exitstatus = pytest.ExitCode.TESTS_FAILED


def main() -> int:
    """Run the full suite or four smoke cases using an explicit disposable DSN.

    Report each test name and the ten slowest test phases.
    The repository root makes shared test fixtures importable; application code
    still comes from the installed package because src is not added to sys.path.

    Returns:
        Pytest exit code, nonzero for failures, absent coverage or skips.
    """
    import pytest

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dsn", required=True)
    parser.add_argument("--smoke", action="store_true", help="Run four database cases")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    cases = SMOKE_TESTS if args.smoke else SUITES + EXTRA_TESTS
    return int(
        pytest.main(
            [
                "-c",
                str(root / "pyproject.toml"),
                "-o",
                f"pythonpath={root} {root / 'services/jobs'}",
                "-o",
                "addopts=",
                "-p",
                "no:cacheprovider",
                "-v",
                "-ra",
                "--tb=short",
                "--durations=10",
                f"--processing-dsn={args.dsn}",
                *(str(root / "tests" / case) for case in cases),
            ],
            plugins=[RequiredDatabaseTests(smoke=args.smoke)],
        )
    )


if __name__ == "__main__":
    raise SystemExit(main())

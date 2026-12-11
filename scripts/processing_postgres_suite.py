"""Run the Processing PostgreSQL test suites and fail if any test is skipped."""

import argparse
from pathlib import Path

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


class RequiredDatabaseTests:
    """Require all database modules and successful execution without skips."""

    def __init__(self) -> None:
        """Initialize outcome tracking for one pytest invocation."""
        self.skipped = False

    def pytest_collection_finish(self, session: pytest.Session) -> None:
        """Reject missing modules or tests that lost their real store fixture.

        Args:
            session: Completed pytest collection.

        Raises:
            pytest.UsageError: If any required module or database fixture is absent.
        """
        present = {item.path.name for item in session.items}
        if not set(SUITES).issubset(present):
            raise pytest.UsageError(
                "The complete Processing PostgreSQL suite is required"
            )
        if any(
            item.path.name in SUITES and "store" not in item.fixturenames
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
            session.exitstatus = pytest.ExitCode.TESTS_FAILED


def main() -> int:
    """Execute fixed database suites using an explicit disposable DSN.

    Report each test name and the ten slowest test phases.
    The repository root makes shared test fixtures importable; application code
    still comes from the installed package because src is not added to sys.path.

    Returns:
        Pytest exit code, nonzero for failures, absent coverage or skips.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dsn", required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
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
                *(str(root / "tests" / name) for name in SUITES),
                str(root / "tests" / "test_catalog_access_keys.py")
                + "::test_redeem_replace_and_revoke_across_browsers",
                str(root / "tests" / "test_ask_conversation.py")
                + "::test_shared_allowance_and_revocation",
                str(root / "tests" / "test_processing_database_safety.py"),
                str(root / "tests" / "test_processing_upload_retention.py"),
                str(root / "tests" / "test_model_definitions.py"),
                str(root / "tests" / "test_model_progress.py"),
                str(root / "tests" / "test_job_lifecycle.py"),
                str(root / "tests" / "test_jobs_client.py"),
                str(root / "tests" / "test_job_service.py")
                + "::test_success_lifecycle_through_real_boundary",
                str(root / "tests" / "test_selection_jobs.py")
                + "::test_lasso_respects_jobs_timeout_ceiling",
                str(root / "tests" / "test_selection_jobs.py")
                + "::test_users_queue_selections_ahead_of_waiting_outlines",
                str(root / "tests" / "test_downstream_model.py"),
            ],
            plugins=[RequiredDatabaseTests()],
        )
    )


if __name__ == "__main__":
    raise SystemExit(main())

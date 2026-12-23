"""Durable multi-session admission, fair claims and independent resource budgets."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from importlib.resources import files
import time
from typing import Any
from uuid import uuid4

import psycopg
import pytest

import eolab_app.processing.job_store as job_store_module
from eolab_jobs.worker_claim import JOB_QUEUE_LOCK_ID
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.models import (
    Artifact,
    PreparedJobPlan,
    ProcessingError,
    JobSubmission,
)
from test_processing_jobs import boundary, store, clip_inputs, HEADERS
from test_processing_calculations import calculation_inputs


def make_plan(
    store: PostgresJobStore, owner: str, payload: str = "small"
) -> tuple[str, PreparedJobPlan]:
    """Store opaque prepared inputs without involving raster algorithms.

    Args:
        store: Empty disposable PostgreSQL store.
        owner: Session identity used by these storage-boundary tests.
        payload: Text retained in the operation specification.

    Returns:
        Plan ID and the immutable data admitted by its application owner.
    """
    plan = PreparedJobPlan({"input": payload}, {"label": "test"}, operation="test.v1")
    return payload, plan


def admit(
    store: PostgresJobStore, owner: str, plan: tuple[str, PreparedJobPlan]
) -> dict[str, Any]:
    """Submit one distinct request for prepared test inputs.

    Args:
        store: Disposable job store.
        owner: Session that owns the plan.
        plan: Prepared plan ID and data.

    Returns:
        Newly accepted job.

    Raises:
        ProcessingError: If the store cannot admit the request.
    """
    return store.submit(owner, uuid4().hex, plan[1], "fixture-input-hash")


def finish(store: PostgresJobStore, job: dict[str, Any]) -> None:
    """Complete an attempt at the storage boundary without running native work.

    Args:
        store: Disposable job store.
        job: Claimed job whose attempt remains current.
    """
    assert store.finish(job["id"], job["attempt_id"], Artifact(1, "0" * 64, "test.csv"))


def test_twelve_sessions_and_full_stack_wait_then_take_turns(
    store: PostgresJobStore,
    request: pytest.FixtureRequest,
) -> None:
    """Admit a 32-job stack plus twelve four-job bursts while execution is held.

    Args:
        store: Real PostgreSQL with deployment defaults.
        request: Owns cleanup of the replacement worker adapter.
    """
    blocker = admit(store, "blocker", make_plan(store, "blocker"))
    active = store.claim_next_job()
    assert active["id"] == blocker["id"]
    owners = ["stack", *(f"session-{index}" for index in range(12))]
    plans = {owner: make_plan(store, owner) for owner in owners}
    requests = ["stack"] * 32 + [owner for owner in owners[1:] for _ in range(4)]
    started = time.perf_counter()
    with ThreadPoolExecutor(max_workers=12) as clients:
        jobs = list(
            clients.map(lambda owner: admit(store, owner, plans[owner]), requests)
        )
    admission_seconds = time.perf_counter() - started
    assert len(jobs) == 80 and all(job["status"] == "queued" for job in jobs)
    assert store.claim_next_job() is None

    finish(store, active)
    # A replacement worker uses the same durable turn history after deployment.
    worker_store = PostgresJobStore(store.limits, store.conninfo)
    request.addfinalizer(worker_store.close)
    worker_store.open()
    expected = {
        owner: sorted(
            (job for job in jobs if job["owner"] == owner),
            key=lambda job: (job["subscribed_at"], job["id"]),
        )
        for owner in owners
    }
    order = []
    drain_started = time.perf_counter()
    while (job := worker_store.claim_next_job()) is not None:
        owner = job["owner"]
        assert job["id"] == expected[owner].pop(0)["id"]
        assert job["started_at"] >= job["created_at"]
        order.append(owner)
        finish(worker_store, job)
    assert len(order) == 80
    # Every waiting session gets one turn in each of the first four rounds.
    for offset in range(0, 52, 13):
        assert set(order[offset : offset + 13]) == set(owners)
    assert order[52:] == ["stack"] * 28
    print(
        f"80 queued jobs, 13 waiting sessions: admission={admission_seconds:.3f}s; "
        f"claim/completion drain={time.perf_counter() - drain_started:.3f}s"
    )


def test_view_lease_releases_only_its_subscriber(store: PostgresJobStore) -> None:
    """Renew an observed preview and collect abandoned handles independently of shared work.

    Args:
        store: Disposable PostgreSQL queue with ordinary lifecycle cleanup.
    """
    key, plan = make_plan(store, "browser")
    plan = replace(plan, work_key="same-range")
    ordinary = admit(store, "browser", (key, plan))
    preview = admit(store, "browser", (key, replace(plan, view_only=True)))
    abandoned = admit(
        store, "other", (key, replace(plan, work_key="other-range", view_only=True))
    )
    assert ordinary["job_id"] == preview["job_id"]
    assert [job["id"] for job in store.list_owned("browser")] == [ordinary["id"]]
    assert store.list_session_jobs_page("other", ("test.v1",), 10) == []
    with psycopg.connect(store.conninfo, autocommit=True) as connection:
        connection.execute(
            "UPDATE processing.view_leases SET expires_at=now()+interval '5 seconds'"
        )
        store.read_owned_jobs("browser", [preview["id"], abandoned["id"]])
        (renewed,) = connection.execute(
            "SELECT subscriber_id FROM processing.view_leases WHERE expires_at>now()+interval '1 minute'"
        ).fetchone()
        assert renewed == preview["id"]
        connection.execute(
            "UPDATE processing.view_leases SET expires_at=now()-interval '1 second' WHERE subscriber_id=%s",
            (abandoned["id"],),
        )
    store.cleanup_candidates()
    assert store.get(abandoned["id"], "other")["status"] == "deleted"
    assert store.cancel(preview["id"], "browser", delete=True)["status"] == "deleted"
    assert store.get(ordinary["id"], "browser")["status"] == "queued"
    assert store.claim_next_job()["id"] == ordinary["job_id"]


def test_many_waiting_jobs_preserve_retry_identity(store: PostgresJobStore) -> None:
    """Accept more than the former session backlog and recover each accepted retry.

    Args:
        store: Disposable PostgreSQL queue.
    """
    plan = make_plan(store, "owner")
    jobs = [admit(store, "owner", plan) for _ in range(140)]
    assert len({job["id"] for job in jobs}) == 140
    for job in (jobs[0], jobs[-1]):
        assert (
            store.submit("owner", job["request_key"], plan[1], "fixture-input-hash")[
                "id"
            ]
            == job["id"]
        )


def test_running_job_does_not_use_waiting_allowance_and_new_session_goes_next(
    store: PostgresJobStore,
) -> None:
    """Keep running capacity separate and schedule a newcomer before a stack tail.

    Args:
        store: Disposable PostgreSQL store.
    """
    plan = make_plan(store, "stack")
    admit(store, "stack", plan)
    active = store.claim_next_job()
    admit(store, "stack", plan)
    admit(store, "stack", plan)
    admit(store, "stack", plan)
    newcomer = admit(store, "newcomer", make_plan(store, "newcomer"))
    finish(store, active)
    with ThreadPoolExecutor(max_workers=2) as workers:
        claims = list(workers.map(lambda _: store.claim_next_job(), range(2)))
    assert sum(job is not None for job in claims) == 1
    claimed = next(job for job in claims if job)
    assert claimed["id"] == newcomer["id"]


def test_concurrent_owners_can_queue_all_requested_jobs(
    store: PostgresJobStore,
) -> None:
    """Serialize admission without rejecting jobs based on backlog size.

    Args:
        store: Disposable PostgreSQL store with no workers draining the queue.
    """
    owners = [f"owner-{index}" for index in range(12)]
    plans = {owner: make_plan(store, owner) for owner in owners}

    with ThreadPoolExecutor(max_workers=12) as clients:
        requests = [
            clients.submit(admit, store, owner, plans[owner]) for owner in owners
        ]
        results = [request.result()["id"] for request in requests]
    assert len(set(results)) == 12


def test_duplicate_concurrent_submission_and_owner_cancel_are_isolated(
    store: PostgresJobStore,
) -> None:
    """Repeated submission creates one job; cancellation frees only its queue place.

    Args:
        store: Disposable PostgreSQL store.
    """
    plan = make_plan(store, "one")
    key = uuid4().hex
    with ThreadPoolExecutor(max_workers=12) as clients:
        jobs = list(
            clients.map(
                lambda _: store.submit("one", key, plan[1], "fixture-input-hash"),
                range(12),
            )
        )
    assert len({job["id"] for job in jobs}) == 1
    first = jobs[0]
    other = admit(store, "two", make_plan(store, "two"))
    with pytest.raises(ProcessingError) as denied:
        store.cancel(first["id"], "two")
    assert denied.value.code == "job_not_found"
    assert store.cancel(first["id"], "one")["status"] == "cancelled"
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT spec,reserved_bytes FROM processing.jobs WHERE id=%s",
            (first["id"],),
        ).fetchone() == (plan[1].specification, first["reserved_bytes"])
    # Only post-cleanup acknowledgement releases retained inputs/disk.
    store.cleaned(first["id"])
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT spec,reserved_bytes FROM processing.jobs WHERE id=%s",
            (first["id"],),
        ).fetchone() == (None, 0)
    assert store.claim_next_job()["id"] == other["id"]
    assert (
        store.submit("one", key, plan[1], "fixture-input-hash")["status"] == "cancelled"
    )


@pytest.mark.parametrize("batch", [False, True])
def test_failed_subscriber_insert_rolls_back_the_entire_submission(
    store: PostgresJobStore, batch: bool
) -> None:
    """A later pipeline failure rolls back all work and subscriber records.

    Args:
        store: Disposable PostgreSQL with the real subscriber size constraint.
        batch: Include a valid neighbor in the transaction that must roll back.
    """
    plan = PreparedJobPlan({}, {}, operation="test.v1", work_key="atomic")
    oversized = replace(plan, presentation={"label": "x" * 32769})
    with pytest.raises(ProcessingError) as failed:
        if batch:
            store.submit_batch(
                "owner",
                [
                    JobSubmission("valid", "valid-hash", plan.operation, plan),
                    JobSubmission("retry", "hash", oversized.operation, oversized),
                ],
            )
        else:
            store.submit("owner", "retry", oversized, "hash")
    assert failed.value.code == "processing_unavailable"
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT count(*) FROM processing.jobs"
        ).fetchone() == (0,)
        assert connection.execute(
            "SELECT count(*) FROM processing.job_subscribers"
        ).fetchone() == (0,)
    accepted = store.submit("owner", "retry", plan, "hash")
    assert accepted["status"] == "queued"
    assert store.find_request("owner", "retry")["id"] == accepted["id"]


def test_admission_returns_after_commit_and_lock_release(
    store: PostgresJobStore,
) -> None:
    """Returned admission is committed and no longer holds the shared mutex.

    Args:
        store: Disposable PostgreSQL store.
    """
    accepted = store.submit(
        "owner", "committed", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT pg_try_advisory_xact_lock(%s)",
            (JOB_QUEUE_LOCK_ID,),
        ).fetchone() == (True,)
        assert connection.execute(
            "SELECT id FROM processing.job_subscribers "
            "WHERE owner='owner' AND request_key='committed'"
        ).fetchone() == (accepted["id"],)


def test_retry_precedes_stopping_work_and_capacity_decisions(
    store: PostgresJobStore,
) -> None:
    """Allow retries but block new identical work until the expired attempt stops.

    Args:
        store: Disposable PostgreSQL store with one expired-lease worker.
    """
    plan = PreparedJobPlan({}, {}, operation="test.v1", work_key="retry-work")
    original = store.submit("owner", "retry", plan, "hash")
    assert store.claim_next_job()["id"] == original["job_id"]
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET lease_until=now()-interval '1 second' WHERE id=%s",
            (original["job_id"],),
        )
    assert store.submit("owner", "retry", plan, "hash")["id"] == original["id"]
    for changed_plan, changed_hash in (
        (plan, "different-inputs"),
        (replace(plan, operation="different-operation"), "hash"),
    ):
        with pytest.raises(ProcessingError) as conflict:
            store.submit("owner", "retry", changed_plan, changed_hash)
        assert conflict.value.code == "request_conflict"
    with pytest.raises(ProcessingError) as stopping:
        store.submit("other-owner", "fresh", plan, "hash")
    assert stopping.value.code == "previous_attempt_stopping"
    assert stopping.value.status == 429
    assert (
        stopping.value.detail
        == "Waiting for the previous attempt to stop. Retrying shortly."
    )
    assert store.find_request("other-owner", "fresh") is None
    store.interrupt_unfinished_jobs_on_restart()
    retry = store.submit("other-owner", "fresh", plan, "hash")
    assert retry["job_id"] != original["job_id"]


def test_record_capacity_recovers_after_worker_maintenance(
    store: PostgresJobStore,
) -> None:
    """Submission retains expired history until worker maintenance reclaims it.

    Args:
        store: Disposable PostgreSQL store.
    """
    plan = make_plan(store, "owner")
    job = admit(store, "owner", plan)
    store.cancel(job["id"], "owner")
    store.cleaned(job["id"])
    assert admit(store, "owner", plan)["status"] == "queued"
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET updated_at=now()-interval '8 days' WHERE id=%s",
            (job["id"],),
        )
    assert admit(store, "owner", plan)["status"] == "queued"
    assert store.find_request("owner", job["request_key"]) is not None
    assert store.cleanup_candidates() == []
    assert store.find_request("owner", job["request_key"]) is None
    assert admit(store, "owner", plan)["status"] == "queued"


@pytest.mark.parametrize(
    "age_seconds,status,reserved_bytes,has_spec,transfer_seconds,pruned",
    [
        (604740, "cancelled", 0, False, None, False),
        (604860, "cancelled", 0, False, None, True),
        (604860, "cancelled", 0, False, 3600, False),
        (604860, "cancelled", 0, False, -60, True),
        (604860, "cancelled", 1, False, None, False),
        (604860, "cancelled", 0, True, None, False),
        (604860, "queued", 0, False, None, False),
        (604860, "running", 0, False, None, False),
        (604860, "cancelling", 0, False, None, False),
        (604860, "ready", 0, False, None, False),
    ],
)
def test_maintenance_prunes_only_old_cleaned_terminal_records(
    store: PostgresJobStore,
    age_seconds: int,
    status: str,
    reserved_bytes: int,
    has_spec: bool,
    transfer_seconds: int | None,
    pruned: bool,
) -> None:
    """Protect recent identities, active jobs, retained files and download leases.

    Args:
        store: Disposable PostgreSQL store.
        age_seconds: Time since the retained job's last update.
        status: Persisted lifecycle state to protect or prune.
        reserved_bytes: Disk reservation still owned by this job.
        has_spec: Whether operation inputs still await file cleanup.
        transfer_seconds: Remaining transfer lifetime, or no transfer.
        pruned: Whether this record is eligible for removal.
    """
    job = admit(store, "owner", make_plan(store, "owner"))
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET status=%s,reserved_bytes=%s,"
            "spec=CASE WHEN %s THEN spec ELSE NULL END,"
            "updated_at=now()-%s*interval '1 second' WHERE id=%s",
            (status, reserved_bytes, has_spec, age_seconds, job["job_id"]),
        )
        if transfer_seconds is not None:
            connection.execute(
                "INSERT INTO processing.transfers(id,job_id,expires_at) "
                "VALUES (%s,%s,now()+%s*interval '1 second')",
                (uuid4().hex, job["job_id"], transfer_seconds),
            )
    store.cleanup_candidates()
    assert (store.find_request("owner", job["request_key"]) is None) == pruned
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT count(*) FROM processing.jobs WHERE id=%s", (job["job_id"],)
        ).fetchone() == (0 if pruned else 1,)


def test_cleanup_acknowledgement_does_not_prune_other_jobs(
    store: PostgresJobStore,
) -> None:
    """Acknowledging one removed artifact must not sweep global job history.

    Args:
        store: Disposable PostgreSQL store.
    """
    plan = make_plan(store, "owner")
    old = admit(store, "owner", plan)
    store.cancel(old["id"], "owner")
    store.cleaned(old["job_id"])
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET updated_at=now()-interval '8 days' WHERE id=%s",
            (old["job_id"],),
        )
    new = admit(store, "owner", plan)
    store.cancel(new["id"], "owner")
    store.cleaned(new["job_id"])
    assert store.find_request("owner", old["request_key"]) is not None
    store.cleanup_candidates()
    assert store.find_request("owner", old["request_key"]) is None
    assert store.find_request("owner", new["request_key"]) is not None


def test_concurrent_maintenance_reclaims_old_records_and_admits_every_request(
    store: PostgresJobStore,
) -> None:
    """Reclaim an expired record while admitting every concurrent request.

    Args:
        store: Disposable PostgreSQL store.
    """
    plan = make_plan(store, "owner")
    old = admit(store, "owner", plan)
    store.cancel(old["id"], "owner")
    store.cleaned(old["job_id"])
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET updated_at=now()-interval '8 days' WHERE id=%s",
            (old["job_id"],),
        )
    with ThreadPoolExecutor(max_workers=8) as clients:
        requests = [clients.submit(admit, store, "owner", plan) for _ in range(12)]
        maintenance = clients.submit(store.cleanup_candidates)
        maintenance.result()
        accepted = [request.result() for request in requests]
    assert len({job["id"] for job in accepted}) == 12
    assert store.find_request("owner", old["request_key"]) is None
    assert store.find_request("owner", accepted[0]["request_key"]) is not None
    assert admit(store, "owner", plan)["status"] == "queued"


@pytest.mark.parametrize(
    ("installed_version", "has_legacy_deadline"),
    [(version, False) for version in range(22, 35)]
    + [pytest.param(29, True, id="29-with-deadline")],
)
def test_queue_upgrade_retains_known_group_turns_after_job_cleanup(
    store: PostgresJobStore, installed_version: int, has_legacy_deadline: bool
) -> None:
    """Check rollback on each starting layout and retain queue history across upgrades.

    Args:
        store: Migrated disposable database with no active workers.
        installed_version: Released schema containing the job when the application upgrades.
        has_legacy_deadline: Whether the installed view exposes the former job deadline before progress.
    """
    with psycopg.connect(store.conninfo, autocommit=True) as connection:
        connection.execute(
            "ALTER SCHEMA processing RENAME TO processing_before_upgrade"
        )
        try:
            schema = files("eolab_jobs").joinpath("schema.sql").read_text()
            if has_legacy_deadline:
                schema = schema.replace(
                    "lease_until timestamptz,",
                    "lease_until timestamptz, deadline_at timestamptz,",
                ).replace(
                    "j.lease_until,j.progress", "j.lease_until,j.deadline_at,j.progress"
                )
            connection.execute(schema)
            connection.execute(
                "INSERT INTO processing.jobs(id,status,operation,reserved_bytes,expires_at,started_at) "
                "VALUES ('shared','ready','test',0,now(),now())"
            )
            connection.execute(
                """INSERT INTO processing.job_subscribers(id,job_id,owner,request_key,created_at,status)
                   VALUES ('one','shared','served','one',now()-interval '1 day',NULL),
                          ('two','shared','served','two',now()-interval '1 day',NULL),
                          ('three','shared','late','three',now()+interval '1 day',NULL),
                          ('four','shared','unknown','four',now()-interval '1 day','cancelled')"""
            )
            # Only the legacy deadline distinguishes the two layouts at this point.
            if installed_version == 22 or has_legacy_deadline:
                connection.execute(
                    "ALTER TABLE processing.jobs DISABLE TRIGGER processing_release_inputs"
                )
                with pytest.raises(job_store_module.UnsupportedProcessingSchemaError):
                    store.migrate()
                assert connection.execute(
                    "SELECT to_regclass('processing.job_turns')"
                ).fetchone() == (None,)
                connection.execute(
                    "ALTER TABLE processing.jobs ENABLE TRIGGER processing_release_inputs"
                )
            for version in range(23, installed_version + 1):
                connection.execute(
                    files("eolab_jobs").joinpath(f"schema_{version}.sql").read_text()
                )
            connection.execute(
                "INSERT INTO processing.jobs(id,status,operation,reserved_bytes,expires_at,started_at) "
                "VALUES ('in-flight','running','test',0,now(),now())"
            )
            if has_legacy_deadline:
                assert connection.execute(
                    "SELECT deadline_at,progress FROM processing.subscribed_jobs WHERE id='one'"
                ).fetchone() == (None, {})
            if installed_version == 33:
                analysis = {"item": "rain", "collection": "c", "action": "analyze"}
                download = {**analysis, "action": "downloads"}
                connection.execute("""INSERT INTO processing.jobs
                       (id, status, operation, reserved_bytes, expires_at, catalog_inputs, summary)
                       SELECT op, 'ready', op, 0, now(),
                              '[{"item":"rain","collection":"c","action":"analyze"},
                                {"item":"rain","collection":"c","action":"downloads"}]'::jsonb,
                              CASE WHEN op = 'model.run.v1' THEN
                                 '{"catalogOutputUses":{}, "fitCatalogInputs":[
                                   {"item":"rain","collection":"c","action":"downloads"}]}'::jsonb
                              ELSE '{}'::jsonb END
                       FROM unnest(ARRAY['model.run.v1', 'raster.clip.v1']) AS op""")
            store.migrate()
            store.migrate()
            if installed_version == 33:
                migrated = connection.execute(
                    """SELECT id, catalog_inputs, summary FROM processing.jobs
                       WHERE id IN ('model.run.v1','raster.clip.v1') ORDER BY id"""
                ).fetchall()
                assert migrated == [
                    ("model.run.v1", [analysis], {"fitCatalogInputs": [analysis]}),
                    ("raster.clip.v1", [analysis, download], {}),
                ]
            (owned,) = store.read_owned_jobs("served", ["one", "three"])
            assert (
                owned["id"],
                owned["status"],
                owned["catalog_inputs"],
                owned["catalog_input_version"],
            ) == ("one", "ready", None, 1)
            assert connection.execute(
                "SELECT status,started_interactive,catalog_input_version FROM processing.jobs WHERE id='in-flight'"
            ).fetchone() == ("running", False, 1)
            assert connection.execute(
                "UPDATE processing.jobs SET catalog_input_version=DEFAULT "
                "WHERE id='in-flight' RETURNING catalog_input_version"
            ).fetchone() == (1,)
            with pytest.raises(psycopg.errors.CheckViolation):
                connection.execute(
                    "UPDATE processing.jobs SET expires_at=NULL WHERE id='in-flight'"
                )
            assert connection.execute(
                "SELECT scheduling_group,urgency FROM processing.job_turns"
            ).fetchall() == [("processing:served", 1)]
            assert connection.execute(
                "SELECT count(*) FROM processing.job_inputs WHERE job_id='shared'"
            ).fetchone() == (0,)
            connection.execute("DELETE FROM processing.jobs WHERE id='shared'")
            assert connection.execute(
                "SELECT scheduling_group FROM processing.job_turns"
            ).fetchall() == [("processing:served",)]
        finally:
            with connection.transaction():
                connection.execute("DROP SCHEMA IF EXISTS processing CASCADE")
                connection.execute(
                    "ALTER SCHEMA processing_before_upgrade RENAME TO processing"
                )


@pytest.mark.parametrize(
    "change",
    [
        "ALTER TABLE processing.habitat_preparation_selections RENAME TO habitat_prepared_areas",
        "DROP INDEX processing.habitat_preparation_selections_selection; "
        "CREATE INDEX habitat_preparation_selections_selection "
        "ON processing.habitat_preparation_selections USING btree (selection)",
        "ALTER TABLE processing.jobs DROP COLUMN input_uploads",
        "DROP TRIGGER processing_release_inputs ON processing.jobs",
        "DROP TRIGGER record_job_turns ON processing.jobs",
        "ALTER TABLE processing.job_inputs DROP CONSTRAINT job_inputs_input_id_fkey",
        "ALTER TABLE processing.jobs DROP COLUMN executor_scope",
        "ALTER TABLE processing.scheduling_state DROP COLUMN handoff_until",
        "ALTER TABLE processing.jobs DROP COLUMN started_interactive",
        "ALTER TABLE processing.worker_report DROP COLUMN check_in_ages",
        "ALTER TABLE processing.jobs DROP COLUMN private_attachment",
        "ALTER TABLE processing.jobs ALTER COLUMN expires_at SET NOT NULL",
        "ALTER TABLE processing.jobs DROP CONSTRAINT durable_job_expiry",
        "DELETE FROM processing.scheduling_state",
        "ALTER TABLE processing.transfers DROP CONSTRAINT transfers_job_id_fkey",
        "ALTER TABLE processing.transfers DROP COLUMN catalog_subject",
        "ALTER TABLE processing.view_leases DROP COLUMN expires_at",
        "ALTER TABLE processing.view_leases DROP CONSTRAINT view_leases_subscriber_id_fkey",
        "DELETE FROM processing.schema_version; INSERT INTO processing.schema_version VALUES (1)",
    ],
)
def test_schema_startup_leaves_partial_or_historical_layout_untouched(
    store: PostgresJobStore, change: str
) -> None:
    """Install a new database, then refuse incomplete or ambiguous layouts without repair.

    Args:
        store: Guarded disposable PostgreSQL store.
        change: Unsupported version history or damaged structure in the current schema.
    """
    with psycopg.connect(store.conninfo, autocommit=True) as connection:
        connection.execute(
            "ALTER SCHEMA processing RENAME TO processing_before_startup_test"
        )
        try:
            store.migrate()
            assert connection.execute(
                "SELECT version FROM processing.schema_version ORDER BY version"
            ).fetchall() == [
                (22,),
                (23,),
                (24,),
                (25,),
                (26,),
                (27,),
                (28,),
                (29,),
                (30,),
                (31,),
                (32,),
                (33,),
                (34,),
                (35,),
            ]
            assert (
                connection.execute(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema='processing' AND table_name IN ('jobs','subscribed_jobs') "
                    "AND column_name IN ('required_disk_bytes','execution_memory_bytes','deadline_at')"
                ).fetchall()
                == []
            )
            plan = make_plan(store, "owner")
            first = admit(store, "owner", plan)
            assert first["catalog_input_version"] == 2
            finish(store, store.claim_next_job())
            connection.execute(change)
            view = connection.execute(
                "SELECT 'processing.subscribed_jobs'::regclass::oid"
            ).fetchone()
            versions = connection.execute(
                "SELECT version FROM processing.schema_version"
            ).fetchall()
            with pytest.raises(
                job_store_module.UnsupportedProcessingSchemaError, match="unsupported"
            ) as failure:
                store.migrate()
            assert "Processing schema" in str(failure.value)
            assert (
                connection.execute(
                    "SELECT 'processing.subscribed_jobs'::regclass::oid"
                ).fetchone()
                == view
            )
            assert (
                connection.execute(
                    "SELECT version FROM processing.schema_version"
                ).fetchall()
                == versions
            )
            assert store.get(first["id"], "owner")["status"] == "ready"
            assert (
                store.find_request("owner", first["request_key"])["id"] == first["id"]
            )
        finally:
            with connection.transaction():
                connection.execute("DROP SCHEMA IF EXISTS processing CASCADE")
                connection.execute(
                    "ALTER SCHEMA processing_before_startup_test RENAME TO processing"
                )


@pytest.mark.parametrize("operation", ["raster-clips", "raster-calculations"])
def test_clip_and_calculation_http_report_session_backlog(
    boundary: Any, store: PostgresJobStore, operation: str
) -> None:
    """Both public submission endpoints admit a burst and describe true exhaustion.

    Args:
        boundary: Real API, source authorization and Processing providers.
        store: Disposable PostgreSQL with a deliberately small waiting budget.
        operation: Public operation endpoint under test.
    """
    client, _, _, _, _ = boundary
    plan = (
        clip_inputs(client)
        if operation == "raster-clips"
        else calculation_inputs(client)
    )
    keys = [uuid4().hex for _ in range(4)]
    responses = [
        client.post(
            f"/api/processing/{operation}",
            json={**plan, "requestId": key},
            headers=HEADERS,
        )
        for key in keys
    ]
    assert [response.status_code for response in responses] == [202, 202, 202, 202]
    assert all(response.json()["status"] == "queued" for response in responses[:3])
    assert responses[-1].json()["status"] == "queued"


def test_shared_cancelled_and_deleted_handles_retain_history_capacity(
    store: PostgresJobStore,
) -> None:
    """Leaving shared work frees a waiting place, but preserves retry identities.

    Args:
        store: Disposable PostgreSQL with independent handle and queue limits.
    """
    plan = PreparedJobPlan({}, {}, operation="test.v1", work_key="shared-history")
    cancelled = store.submit("returning", "old", plan, "hash")
    deleted = store.submit("departed", "old", plan, "hash")
    keeper = store.submit("keeper", "live", plan, "hash")
    assert store.cancel(cancelled["id"], "returning")["status"] == "cancelled"
    store.cancel(deleted["id"], "departed")
    assert store.cancel(deleted["id"], "departed", delete=True)["status"] == "deleted"

    replacement = store.submit("returning", "new", plan, "hash")
    assert replacement["job_id"] == keeper["job_id"] == cancelled["job_id"]
    assert replacement["id"] != cancelled["id"]
    assert store.submit("returning", "another", plan, "hash")["status"] == "queued"
    assert store.submit("visitor", "new", plan, "hash")["status"] == "queued"
    assert store.submit("returning", "old", plan, "hash")["status"] == "cancelled"
    assert store.submit("departed", "old", plan, "hash")["status"] == "deleted"


def test_owner_waiting_budget_ignores_nonqueued_persisted_history(
    store: PostgresJobStore,
) -> None:
    """Only waiting work occupies the owner's queue allowance across all states.

    Args:
        store: Disposable PostgreSQL containing active and retained history.
    """
    statuses = (
        "running",
        "cancelling",
        "ready",
        "failed",
        "cancelled",
        "interrupted",
        "expired",
        "deleted",
    )
    history = [
        store.submit(
            "owner", status, PreparedJobPlan({}, {}, operation="test.v1"), "hash"
        )
        for status in statuses
    ]
    with psycopg.connect(store.conninfo) as connection:
        for status, job in zip(statuses, history, strict=True):
            connection.execute(
                "UPDATE processing.jobs SET status=%s WHERE id=%s",
                (status, job["job_id"]),
            )
    assert (
        store.submit(
            "owner", "waiting", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
        )["status"]
        == "queued"
    )
    assert (
        store.submit(
            "owner", "extra", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
        )["status"]
        == "queued"
    )


def test_queue_activity_counts_shared_work_until_its_worker_stops(
    boundary: Any, store: PostgresJobStore
) -> None:
    """Show the map one global snapshot without disclosing subscribers.

    Args:
        boundary: HTTP client for a browser with no jobs of its own.
        store: Disposable PostgreSQL queue used by the HTTP service.
    """
    client, *_ = boundary
    endpoint = "/api/processing/queue-activity"
    idle = client.get(endpoint)
    empty = {"running": 0, "cancelling": 0, "queued": 0}
    assert idle.json() == {
        **empty,
        "observedAt": idle.json()["observedAt"],
        "processing": empty,
        "workers": None,
        "capacity": 1,
        "interactiveOnly": False,
        "oldestQueuedSeconds": None,
    }
    assert idle.headers["cache-control"] == "no-store"
    shared = PreparedJobPlan({}, {}, operation="test.v1", work_key="same")
    first = store.submit("a", "first", shared, "hash")
    second = store.submit("b", "second", shared, "hash")
    waiting = client.get(endpoint).json()
    assert waiting["processing"] == {**empty, "queued": 1}
    assert (waiting["running"], waiting["queued"]) == (0, 1)
    claimed = store.claim_next_job()
    store.submit("c", "third", PreparedJobPlan({}, {}, operation="test.v1"), "hash")
    active = client.get(endpoint).json()
    assert (active["running"], active["queued"], active["cancelling"]) == (1, 1, 0)
    assert active["oldestQueuedSeconds"] >= 0
    store.cancel(first["id"], "a")
    assert store.cancel(second["id"], "b")["status"] == "cancelling"
    stopping = client.get(endpoint).json()
    assert (stopping["running"], stopping["queued"], stopping["cancelling"]) == (1, 1, 1)
    assert stopping["processing"] == {"running": 1, "queued": 1, "cancelling": 1}
    assert store.finish(claimed["id"], claimed["attempt_id"], None)
    released = client.get(endpoint).json()
    assert (released["running"], released["queued"], released["cancelling"]) == (0, 1, 0)


def test_queue_ages_worker_check_ins_independently_of_jobs(
    boundary: Any, store: PostgresJobStore
) -> None:
    """Keep current waits visible when one worker or the entire reporter goes quiet.

    Args:
        boundary: HTTP client without a subscriber in the queue.
        store: Disposable PostgreSQL store with two configured workers.
    """
    client, *_ = boundary
    store.limits = replace(store.limits, worker_count=2)
    store.submit("private", "first", PreparedJobPlan({}, {}, "test.v1"), "hash")
    with psycopg.connect(store.conninfo) as db:
        db.execute("UPDATE processing.jobs SET created_at=now()-interval '2 minutes'")
    store.submit("private", "later", PreparedJobPlan({}, {}, "test.v1"), "hash")
    store.record_worker_report([0, 12], 4194304, 1.5)
    endpoint = "/api/processing/queue-activity"
    fresh = client.get(endpoint).json()
    assert fresh["queued"] == 2 and 120 <= fresh["oldestQueuedSeconds"] < 150
    assert fresh["workers"] == {
        "ageSeconds": fresh["workers"]["ageSeconds"],
        "reporting": 2,
        "memoryBytes": 4194304,
        "cpuCores": 1.5,
    }
    with psycopg.connect(store.conninfo) as db:
        db.execute("UPDATE processing.worker_report SET observed_at=now()-interval '5 seconds'")
    assert client.get(endpoint).json()["workers"]["reporting"] == 1
    with psycopg.connect(store.conninfo) as db:
        db.execute("UPDATE processing.worker_report SET observed_at=now()-interval '15 seconds'")
    stale = client.get(endpoint).json()
    assert stale["queued"] == 2 and stale["workers"]["ageSeconds"] >= 15
    assert stale["workers"]["reporting"] is None
    assert stale["workers"]["memoryBytes"] is stale["workers"]["cpuCores"] is None
    store.record_worker_report([0, 0], None, 0.0)
    recovered = client.get(endpoint).json()["workers"]
    assert recovered["reporting"] == 2 and recovered["memoryBytes"] is None
    assert recovered["cpuCores"] == 0


@pytest.mark.parametrize("cancelling", [False, True])
def test_zero_disk_active_attempt_still_occupies_execution_capacity(
    store: PostgresJobStore, cancelling: bool
) -> None:
    """No disk reservation is needed to retain a live attempt's slot and memory.

    Args:
        store: Disposable PostgreSQL with no retained result metadata reservation.
        cancelling: Whether the worker still owns a cancelled attempt.
        budget: Execution resource that deliberately permits only one attempt.
    """
    store.limits = replace(store.limits, worker_count=1)
    first = store.submit(
        "first", "one", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    waiting = store.submit(
        "second", "two", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    claimed = store.claim_next_job()
    assert claimed["id"] == first["job_id"] and claimed["reserved_bytes"] == 0
    if cancelling:
        assert store.cancel(first["id"], "first")["status"] == "cancelling"
    assert store.claim_next_job() is None
    assert store.finish(
        claimed["id"],
        claimed["attempt_id"],
        None if cancelling else Artifact(0, "0" * 64, "empty.csv"),
    )
    assert store.claim_next_job()["id"] == waiting["job_id"]


@pytest.mark.parametrize(
    "status", ["ready", "failed", "cancelled", "interrupted", "expired", "deleted"]
)
def test_retained_terminal_files_do_not_reserve_capacity(
    store: PostgresJobStore, status: str
) -> None:
    """All terminal file states allow new preparation while preserving their cleanup metadata.

    Args:
        store: Disposable PostgreSQL queue.
        status: Terminal state whose files have not yet been removed.
    """
    retained = store.submit(
        "retained", "old", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    old = store.claim_next_job()
    assert store.finish(old["id"], old["attempt_id"], Artifact(80, "0" * 64, "old.csv"))
    if status != "ready":
        with psycopg.connect(store.conninfo) as connection:
            connection.execute(
                "UPDATE processing.jobs SET status=%s WHERE id=%s",
                (status, retained["job_id"]),
            )
    pending = store.submit(
        "next", "new", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    current = store.claim_next_job()
    assert current["id"] == pending["job_id"]
    saved = store.save_prepared_job(
        current["id"],
        current["attempt_id"],
        PreparedJobPlan({"prepared": True}, {}, operation="test.v1"),
    )
    assert saved["status"] == "running" and saved["reserved_bytes"] == 0
    assert saved["attempt_id"] == current["attempt_id"]
    assert store.get(retained["id"], "retained")["reserved_bytes"] == 80

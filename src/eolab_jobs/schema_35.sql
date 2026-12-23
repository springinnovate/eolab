-- The deployment has one Processing supervisor. Only its latest sample is needed.
CREATE TABLE processing.worker_report (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    observed_at timestamptz NOT NULL,
    check_in_ages double precision[] NOT NULL,
    memory_bytes bigint CHECK (memory_bytes >= 0),
    cpu_cores double precision CHECK (cpu_cores >= 0)
);
INSERT INTO processing.schema_version VALUES (35);

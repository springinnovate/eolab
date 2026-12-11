-- A map view owns its subscriber independently of other users of the same job.
CREATE TABLE processing.view_leases (
    subscriber_id text PRIMARY KEY REFERENCES processing.job_subscribers(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX view_leases_expiry ON processing.view_leases(expires_at);
INSERT INTO processing.schema_version VALUES (32);

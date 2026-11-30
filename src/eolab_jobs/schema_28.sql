-- Live request executors may wait for a slot until their caller disconnects.
-- Durable Processing jobs still require an expiry for result and record cleanup.
ALTER TABLE processing.jobs
    ALTER COLUMN expires_at DROP NOT NULL,
    ADD CONSTRAINT durable_job_expiry CHECK (executor_scope IS NOT NULL OR expires_at IS NOT NULL);
INSERT INTO processing.schema_version VALUES (28);

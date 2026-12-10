-- A live transfer rechecks the exact file it is sending when catalog permissions change.
ALTER TABLE processing.transfers ADD COLUMN catalog_output text;
-- Existing rows and older writers carry job-wide permissions. The new writer explicitly records version 2.
ALTER TABLE processing.jobs ADD COLUMN catalog_input_version smallint NOT NULL DEFAULT 1;
CREATE OR REPLACE VIEW processing.subscribed_jobs AS
SELECT s.id,s.owner,s.request_key,s.request_hash,s.presentation,s.job_id,
       j.created_at,s.created_at AS subscribed_at,
       greatest(s.updated_at,j.updated_at) AS updated_at,j.expires_at,
       CASE WHEN s.status='cancelling' AND j.status<>'cancelling' THEN 'cancelled'
            ELSE coalesce(s.status,j.status) END AS status,
       j.operation,CASE WHEN j.spec IS NULL THEN NULL ELSE j.summary END AS spec,
       j.reserved_bytes,j.attempt_id,j.lease_until,j.progress,
       CASE WHEN s.status IS NULL THEN j.artifact END AS artifact,
       CASE WHEN s.status IS NULL THEN j.error END AS error,
       j.summary,j.metadata_expires_at,s.deletion_id,s.deletion_undo_until,
       CASE WHEN s.status IS DISTINCT FROM 'deleted'
                 AND (j.metadata_expires_at IS NULL OR j.metadata_expires_at>now())
            THEN j.retained_metadata END AS retained_metadata,
       CASE WHEN s.status IS DISTINCT FROM 'deleted' AND j.metadata_expires_at>now()
            THEN j.retained_outcome END AS retained_outcome,
       j.catalog_inputs,j.catalog_input_version
FROM processing.job_subscribers s JOIN processing.jobs j ON j.id=s.job_id;

INSERT INTO processing.schema_version VALUES (31);

-- NULL identifies jobs created before catalog inputs were recorded.
ALTER TABLE processing.jobs ADD COLUMN catalog_inputs jsonb
    CHECK (jsonb_typeof(catalog_inputs) = 'array');

-- A transfer may outlive its HTTP request. Store only references to revocable sessions.
ALTER TABLE processing.transfers ADD COLUMN catalog_subject jsonb, ADD COLUMN subscriber_id text;

-- Older installations expose deadline_at before progress. PostgreSQL cannot
-- remove a column with CREATE OR REPLACE VIEW. Rebuild the view in this transaction.
DROP VIEW processing.subscribed_jobs;
CREATE VIEW processing.subscribed_jobs AS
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
       j.catalog_inputs
FROM processing.job_subscribers s JOIN processing.jobs j ON j.id=s.job_id;

INSERT INTO processing.schema_version VALUES (30);

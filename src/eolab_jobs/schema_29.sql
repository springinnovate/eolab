-- The worker's private descriptor is excluded from subscribed_jobs and retained outcomes.
ALTER TABLE processing.jobs ADD COLUMN private_attachment jsonb;
CREATE INDEX private_attachment_requests ON processing.jobs ((private_attachment->>'request_key'))
    WHERE private_attachment IS NOT NULL AND status='ready';
INSERT INTO processing.schema_version VALUES (29);
